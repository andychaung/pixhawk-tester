import time
import sys


def _log(msg):
    print(f"[CONN] {msg}")
    try:
        import os
        if getattr(sys, 'frozen', False):
            log_dir = os.path.dirname(sys.executable)
        else:
            log_dir = os.path.dirname(os.path.abspath(__file__))
        with open(os.path.join(log_dir, "pixhawk_tester.log"), "a", encoding="utf-8") as f:
            f.write(f"[CONN] {msg}\n")
    except Exception:
        pass


from pymavlink import mavutil


class PixhawkConnection:
    def __init__(self, port: str = None, baud: int = 115200):
        self.port = port
        self.baud = baud
        self.master = None
        self._msg_cache = {}
        self._dmesg_cache = None
        self._uorb_top_cache = None
        self._hw_version_cache = None

    def connect(self, max_retries: int = 3, heartbeat_timeout: float = 8.0) -> bool:
        if self.port is None:
            self.port = self._auto_detect_port()
        if self.port is None:
            _log("No port detected")
            return False

        _log(f"Attempting connect to {self.port} @ {self.baud}, retries={max_retries}")

        for attempt in range(max_retries):
            try:
                _log(f"Attempt {attempt+1}: opening mavlink_connection...")
                self.master = mavutil.mavlink_connection(
                    self.port, baud=self.baud,
                    source_system=255, source_component=0,
                )
                # 链路被打死时 pyserial 的 write() 会永久阻塞（实测：FC 侧 USB
                # 不再消费 OUT 端点，写 1 字节即挂死，GUI 表现为主界面假死）。
                # 设写超时让它 2s 内快速失败，交给上层的重试/报错路径。
                try:
                    self.master.port.write_timeout = 2.0
                except Exception:
                    pass
                _log(f"Attempt {attempt+1}: port opened, sending heartbeats...")
                time.sleep(0.3)

                self._send_heartbeat_burst(count=3)
                _log(f"Attempt {attempt+1}: waiting for heartbeat ({heartbeat_timeout}s)...")
                hb = self.master.wait_heartbeat(timeout=heartbeat_timeout)
                if hb:
                    _log(f"Attempt {attempt+1}: GOT heartbeat! type={hb.type}, autopilot={hb.autopilot}")
                    self._request_all_streams()
                    # 预抓 1：启动日志。缓冲是约 4KB 的环形区，preflight 警告
                    # 每秒刷 3~4 行，一两分钟就把启动段冲光——必须在链路刚通的
                    # 最早时刻抓一次。约 0.3s。
                    try:
                        self.get_dmesg()
                    except Exception as e:
                        _log(f"prefetch dmesg failed: {e}")
                    # 预抓 2：uorb top。连接刚建立时遥测流尚在 ramp-up、链路最空闲，
                    # 此时一次性表格回传最快最稳；抓不到则留给测试时再抓（不缓存空表）
                    try:
                        self.get_uorb_top(_retry=False)
                    except Exception as e:
                        _log(f"prefetch uorb top failed: {e}")
                    return True

                _log(f"Attempt {attempt+1}: no heartbeat received")
                if attempt < max_retries - 1:
                    self.master.close()
                    time.sleep(0.5)
            except Exception as e:
                _log(f"Attempt {attempt+1}: EXCEPTION: {e}")
                if self.master:
                    try:
                        self.master.close()
                    except Exception:
                        pass
                time.sleep(0.5)

        _log("All attempts failed, returning False")
        return False

    def _send_heartbeat_burst(self, count=3):
        for _ in range(count):
            try:
                self.master.mav.heartbeat_send(
                    mavutil.mavlink.MAV_TYPE_GCS,
                    mavutil.mavlink.MAV_AUTOPILOT_INVALID,
                    0, 0, 0,
                )
            except Exception:
                pass
            time.sleep(0.05)

    def _auto_detect_port(self) -> str:
        import serial.tools.list_ports
        ports = serial.tools.list_ports.comports()
        candidates = []
        for p in ports:
            desc = (p.description or "").lower()
            if any(k in desc for k in ["pixhawk", "px4", "3dr", "fmuv", "ardupilot"]):
                return p.device
            if p.vid is not None:
                if p.vid in (0x26AC, 0x2DA3, 0x1209, 0x317D):
                    candidates.append(p.device)
        if candidates:
            return candidates[0]
        for p in ports:
            if "usb" in p.description.lower() or "serial" in p.description.lower():
                candidates.append(p.device)
        return candidates[0] if candidates else None

    def _request_all_streams(self):
        stream_ids = [
            (mavutil.mavlink.MAV_DATA_STREAM_RAW_SENSORS, 20),
            (mavutil.mavlink.MAV_DATA_STREAM_EXTENDED_STATUS, 10),
            (mavutil.mavlink.MAV_DATA_STREAM_RC_CHANNELS, 5),
            (mavutil.mavlink.MAV_DATA_STREAM_POSITION, 5),
            (mavutil.mavlink.MAV_DATA_STREAM_EXTRA1, 10),
            (mavutil.mavlink.MAV_DATA_STREAM_EXTRA2, 5),
        ]
        for stream_id, rate in stream_ids:
            try:
                self.master.mav.request_data_stream_send(
                    self.master.target_system,
                    self.master.target_component,
                    stream_id,
                    rate,
                    1,
                )
            except Exception:
                pass

        msg_intervals = [
            (24, 200000),    # GPS_RAW_INT - 5Hz
            (124, 200000),   # GPS2_RAW - 5Hz
            (2, 500000),     # SYSTEM_TIME - 2Hz
            (65, 200000),    # RC_CHANNELS - 5Hz
            (36, 200000),    # SERVO_OUTPUT_RAW - 5Hz
            (29, 100000),    # SCALED_PRESSURE - 10Hz
            (137, 100000),   # SCALED_PRESSURE2 - 10Hz
            (105, 100000),   # HIGHRES_IMU - 10Hz
            (54, 200000),    # VIBRATION - 5Hz
        ]
        for msg_id, interval_us in msg_intervals:
            try:
                self.master.mav.message_interval_send(msg_id, interval_us)
            except Exception:
                pass

    def flush_buffer(self):
        try:
            self.master.port.flushInput()
        except Exception:
            pass
        while self.master.recv_match(blocking=False):
            pass

    def wait_for_msg(self, msg_type: str, timeout: float = 2.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            msg = self.master.recv_match(type=msg_type, blocking=True, timeout=0.1)
            if msg:
                return msg
        return None

    def wait_for_msg_any(self, msg_types, timeout: float = 1.0):
        """等待任一指定类型的消息，返回 (type, msg)；超时返回 None。"""
        deadline = time.time() + timeout
        while time.time() < deadline:
            msg = self.master.recv_match(blocking=True, timeout=0.1)
            if msg is not None:
                mtype = msg.get_type()
                if mtype in msg_types:
                    return mtype, msg
        return None

    def read_param(self, param_id: str, timeout: float = 2.0):
        for _ in range(2):
            self.master.mav.param_request_read_send(
                self.master.target_system,
                self.master.target_component,
                param_id.encode("utf-8"),
                -1,
            )
            msg = self.wait_for_msg("PARAM_VALUE", timeout)
            if msg and msg.param_id.strip("\x00") == param_id:
                return msg.param_value
        return None

    def write_param(self, param_id: str, value: float, timeout: float = 2.0) -> bool:
        self.master.mav.param_set_send(
            self.master.target_system,
            self.master.target_component,
            param_id.encode("utf-8"),
            value,
            mavutil.mavlink.MAV_PARAM_TYPE_REAL32,
        )
        deadline = time.time() + timeout
        while time.time() < deadline:
            msg = self.master.recv_match(type="PARAM_VALUE", blocking=True, timeout=0.1)
            if msg and msg.param_id.strip("\x00") == param_id:
                return abs(msg.param_value - value) < 1e-4
        return False

    def send_command(self, command: int, p1=0, p2=0, p3=0, p4=0, timeout=3.0):
        self.master.mav.command_long_send(
            self.master.target_system,
            self.master.target_component,
            command,
            0,
            p1, p2, p3, p4, 0, 0, 0,
        )
        deadline = time.time() + timeout
        while time.time() < deadline:
            msg = self.master.recv_match(type="COMMAND_ACK", blocking=True, timeout=0.1)
            if msg and msg.command == command:
                return msg.result
        return None

    def reset_nsh_shell(self, send_ctrl_c: bool = False):
        """复位 NSH 会话：清空两端缓冲 + 发一个裸换行确认提示符。

        **默认不发 Ctrl+C。** Ctrl+C 打到正在输出/正在 sleep 的 shell 上，实测
        会把 SERIAL_CONTROL 链路打死（之后 RX=0、写 1 字节即 Write timeout，
        只能整板重新上电）。`send_nsh_command` 已改用 require_echo 判结束，
        不再需要靠 Ctrl+C 兜住上一条命令的尾巴。
        只有明确判断「有命令在持续刷屏、必须掐掉」时才允许 send_ctrl_c=True。
        """
        _log("Resetting NSH shell state")
        try:
            self.master.port.flushInput()
            self.master.port.flushOutput()
        except Exception as e:
            _log(f"Flush failed: {e}")

        if send_ctrl_c:
            ctrl_c = b'\x03'
            data_list = list(ctrl_c) + [0] * 69
            try:
                self.master.mav.serial_control_send(
                    mavutil.mavlink.SERIAL_CONTROL_DEV_SHELL,
                    mavutil.mavlink.SERIAL_CONTROL_FLAG_EXCLUSIVE | \
                    mavutil.mavlink.SERIAL_CONTROL_FLAG_RESPOND,
                    0, 0, 1, data_list
                )
                time.sleep(0.05)

                while self.master.recv_match(type="SERIAL_CONTROL", blocking=False):
                    pass
            except Exception as e:
                _log(f"Ctrl+C send failed: {e}")

        newline = b'\n'
        data_list = list(newline) + [0] * 69
        try:
            self.master.mav.serial_control_send(
                mavutil.mavlink.SERIAL_CONTROL_DEV_SHELL,
                mavutil.mavlink.SERIAL_CONTROL_FLAG_EXCLUSIVE | \
                mavutil.mavlink.SERIAL_CONTROL_FLAG_RESPOND,
                0, 0, 1, data_list
            )
            time.sleep(0.12)

            response = []
            deadline = time.time() + 0.5
            while time.time() < deadline:
                msg = self.master.recv_match(type="SERIAL_CONTROL", blocking=True, timeout=0.12)
                if msg and msg.count > 0:
                    chunk = bytes(msg.data[:msg.count]).decode('ascii', errors='ignore')
                    response.append(chunk)
                elif not msg:
                    break

            result = ''.join(response)
            _log(f"Shell reset complete, response: {len(result)} chars")
        except Exception as e:
            _log(f"Newline send failed: {e}")
        
        try:
            self.master.port.flushInput()
        except Exception:
            pass
        while self.master.recv_match(blocking=False):
            pass

    def warmup_nsh_shell(self, timeout=5.0):
        """Warmup NSH shell with retry logic to ensure it's ready."""
        _log("Warming up NSH shell...")
        
        # Flush buffers first
        try:
            self.master.port.flushInput()
            self.master.port.flushOutput()
        except Exception:
            pass
        
        # Try a simple command with retries
        for attempt in range(3):
            try:
                _log(f"Warmup attempt {attempt + 1}")
                result = self.send_nsh_command("ver", timeout=timeout)
                if result and len(result) > 10:
                    _log(f"Warmup successful, got {len(result)} chars")
                    time.sleep(0.5)  # Stabilization delay
                    return True
                _log(f"Warmup attempt {attempt + 1} failed, result length: {len(result)}")
            except Exception as e:
                _log(f"Warmup attempt {attempt + 1} exception: {e}")
            
            if attempt < 2:
                time.sleep(0.5)
                self.reset_nsh_shell()
                time.sleep(0.3)
        
        _log("Warmup failed after 3 attempts")
        return False

    def send_nsh_command(self, cmd: str, timeout=3.0, max_retries=2,
                         idle_timeout=1.0, require_echo=True) -> str:
        """Send NSH command via SERIAL_CONTROL and return response with retry.

        idle_timeout: 连续多少秒收不到任何 SERIAL_CONTROL 帧就认为命令已结束。
        默认 1.0s 适合普通命令；对内部会 sleep 的命令必须放大——`uorb top -1`
        固定睡 2s 做统计窗口（uORBDeviceMaster.cpp showTop: px4_usleep(2000000)），
        期间 shell 一个字都不输出，1.0s 空闲判据会在刚收到命令回显时就收工，
        表永远抓不到（实测 55 字节 = 仅回显 + 清屏转义）。

        require_echo（**默认开启**）: True 时只有「命令回显之后」出现的 'nsh>'
        才算命令结束。发送前的 flush_buffer 只能丢掉**已到达**的旧提示符，上一条命令的尾巴仍
        可能还在链路在途；本次一读就撞上旧 'nsh>' 立刻返回（实测 55 字节 =
        启动横幅 + 旧提示符 + 本次回显 + 清屏转义），而命令真正的输出被留在
        shell 里继续跑——于是同一命令被反复下发、输出层层叠加，正是把 shell
        与链路打死的成因。输出量大且开头静默的命令必须用它。
        2026-10-22 板上逐条实测：help/mtd/mtd status/mtd readtest/mtd rwtest/
        listener(多主题)/ifconfig/ver all/param show(67KB)/df/ls/free/dmesg(4KB)/
        px4io status/uorb top 共 20+ 条，开启后全部正常回传且
        0.2~3.0s 完成，无一例外——因此把它设为默认，任何命令都不会再撞上
        在途的旧提示符。万一某条命令的回显被链路截断（find 不到），只是退化为
        靠 idle_timeout 收工，不会丢数据。
        """
        for attempt in range(max_retries + 1):
            _log(f"Sending NSH command (attempt {attempt + 1}): {cmd}")

            # 发送前清空缓冲：丢弃上一条命令残留的 'nsh>' 提示符，
            # 否则本次会立即匹配到旧提示符而提前返回。这样可省去大量 reset_nsh_shell 调用。
            try:
                self.flush_buffer()
            except Exception:
                pass

            data_bytes = (cmd + "\n").encode('ascii')
            data_list = list(data_bytes) + [0] * (70 - len(data_bytes))
            count = len(data_bytes)
            flags = mavutil.mavlink.SERIAL_CONTROL_FLAG_EXCLUSIVE | \
                    mavutil.mavlink.SERIAL_CONTROL_FLAG_RESPOND
            
            try:
                self.master.mav.serial_control_send(
                    mavutil.mavlink.SERIAL_CONTROL_DEV_SHELL,
                    flags,
                    0,
                    0,
                    count,
                    data_list
                )
                
                response = []
                deadline = time.time() + timeout
                last_msg_time = time.time()
                
                while time.time() < deadline:
                    msg = self.master.recv_match(type="SERIAL_CONTROL", blocking=True, timeout=0.3)
                    if msg:
                        last_msg_time = time.time()
                        if msg.count > 0:
                            chunk = bytes(msg.data[:msg.count]).decode('ascii', errors='ignore')
                            response.append(chunk)
                            _log(f"Received chunk: {len(chunk)} chars")
                        
                        joined = ''.join(response)
                        if require_echo:
                            p = joined.find(cmd)
                            if p >= 0 and 'nsh>' in joined[p + len(cmd):]:
                                _log("Found prompt after echo, command complete")
                                break
                        elif 'nsh>' in joined:
                            _log("Found prompt, command complete")
                            break
                    elif time.time() - last_msg_time > idle_timeout:
                        break
                
                result = ''.join(response)
                _log(f"NSH response length: {len(result)} chars")
                
                # If we got a reasonable response, return it
                if len(result) > 5:
                    return result
                
                # If response is too short and we have retries left, try again
                if attempt < max_retries:
                    _log(f"Response too short ({len(result)} chars), retrying...")
                    time.sleep(0.3)
                    self.reset_nsh_shell()
                    continue
                    
                return result
                
            except Exception as e:
                _log(f"NSH command exception: {e}")
                if attempt < max_retries:
                    time.sleep(0.3)
                    self.reset_nsh_shell()
                    continue
                return ""
        
        return ""

    def get_dmesg(self, timeout=8.0) -> str:
        """取启动日志一次并整会话缓存。

        启动日志是静态的，硬件/CAN 各套件复用同一份，不再每条测试各跑一次 dmesg。
        抓取时机很关键：NuttX 的 dmesg 是**环形缓冲**（实测容量约 4 KB），
        合格板启动段本身约 2 KB，而 preflight 警告每秒刷 3~4 行——上电后
        一两分钟启动段就被冲得一个字不剩（2026-10-22 实测：连接后不重抓，
        缓冲里只剩运行期 WARN，首行还是被截断的半行）。所以本方法在
        `connect()` 里**预抓**（此时链路刚通、离上电最近），后续调用直接复用。
        """
        if self._dmesg_cache is None:
            self._dmesg_cache = self.send_nsh_command("dmesg", timeout=timeout) or ""
        return self._dmesg_cache

    def refresh_live_caches(self):
        """每轮测试开始前调用：清掉「随时间变化的实时数据」缓存。

        `uorb top` 的 RATE 是某一时刻 2s 窗口的快照。同一连接上跑第二轮时若
        复用第一轮的表，测到的是旧速率——器件中途掉速/停摆会被漏判（虚假 PASS）。
        静态信息不清：硬件版本（`ver all`）整会话有效；启动日志只在最早时刻
        才有价值，重抓只会更晚，故保留 connect 时的预抓副本。
        """
        self._uorb_top_cache = None
        _log("live caches cleared (uorb top table will be re-captured)")

    def _send_serial(self, data: bytes):
        """Send raw bytes to the NSH shell via SERIAL_CONTROL."""
        data = bytes(data).ljust(70, b"\x00")
        flags = mavutil.mavlink.SERIAL_CONTROL_FLAG_EXCLUSIVE | \
                mavutil.mavlink.SERIAL_CONTROL_FLAG_RESPOND
        self.master.mav.serial_control_send(
            mavutil.mavlink.SERIAL_CONTROL_DEV_SHELL,
            flags, 0, 0, len(data), list(data)
        )

    def get_hw_version(self):
        """读取硬件版本：`ver all` 输出中的 HW FMUM ID，整会话缓存。

        返回如 '0x003'（小写）；读取失败返回 None，调用方使用兜底阈值。
        """
        if self._hw_version_cache is not None:
            return self._hw_version_cache or None
        import re
        self._hw_version_cache = ""
        for attempt in range(3):
            out = self.send_nsh_command("ver all", timeout=3.0) or ""
            m = re.search(r'HW FMUM ID:\s*(0x[0-9A-Fa-f]+)', out, re.IGNORECASE)
            if m:
                self._hw_version_cache = m.group(1).lower()
                break
            _log(f"ver all attempt {attempt+1}: no HW FMUM ID in {len(out)} chars")
            time.sleep(0.4)
        _log(f"HW version (FMUM ID): {self._hw_version_cache or '?'}")
        return self._hw_version_cache or None

    def get_uorb_top(self, timeout: float = 15.0, force: bool = False,
                     _retry: bool = True) -> dict:
        """Capture `uorb top -1` frequency table once, cache for the whole run.

        Returns {topic: {instance: rate_hz}}. The RATE column is the kernel's
        real publish rate — unlike `listener -n` which is capped by the 57600
        baud print speed and therefore reports a fake low rate.

        **`uorb top -1` 是一次性命令，不是刷屏命令。** 固件
        platforms/common/uORB/uORBDeviceMaster.cpp::showTop()：参数 '-1' →
        only_once=true → `px4_usleep(2000000)` 睡 2s 做统计窗口 → 打印一次表格
        → `if (only_once) quit = true;` 自己退出回提示符。
        所以这里按普通 NSH 命令处理：发命令 → 等 'nsh>'，**绝不发 Ctrl+C**。
        上一版误把它当持续流，在表格尚未回传时多轮 Ctrl+C 打断正在输出的
        shell——这正是把链路打死的直接原因（实测后果：之后 RX=0、写 1 字节
        即 Write timeout，只能整板重新上电）。
        唯一需要特殊对待的是固件那 2 秒静默：空闲收工判据必须 > 2s，
        否则只收到命令回显就返回（实测 55 字节 = 回显 + 清屏转义，表永远为空）。
        """
        if self._uorb_top_cache is not None and not force:
            return self._uorb_top_cache

        _tc = time.time()
        raw_out = self.send_nsh_command("uorb top -1", timeout=timeout,
                                        max_retries=0, idle_timeout=3.5,
                                        require_echo=True) or ""
        _log(f"uorb top raw: {len(raw_out)} chars in {time.time()-_tc:.2f}s, "
             f"prompt={'nsh>' in raw_out}")

        import re
        table = {}
        # 表格行带 ANSI 转义（\x1b[2J 清屏 / \x1b[K 清行），须先剥离再按行解析
        raw = re.sub(r'\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])', '', raw_out)
        for line in raw.split('\n'):
            # TOPIC INST #SUB RATE #Q SIZE
            m = re.match(r'([a-z_0-9]+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$',
                         line.strip())
            if m:
                table.setdefault(m.group(1), {})[int(m.group(2))] = int(m.group(4))
        _log(f"uorb top captured: {len(table)} topics, "
             f"sensor_gyro={table.get('sensor_gyro')}, "
             f"sensor_mag={table.get('sensor_mag')}")
        if not table:
            try:
                import os
                dbg = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                   "uorb_top_raw.txt")
                with open(dbg, "w", encoding="utf-8", errors="replace") as f:
                    f.write(raw_out)
                _log(f"uorb top raw dumped to {dbg}")
            except Exception:
                pass
            # 空表 → 复位 shell 会话后重抓一次（表格未回传/提示符未等到）
            if _retry:
                _log("uorb top empty, resetting shell & retrying once")
                time.sleep(0.5)
                try:
                    self.reset_nsh_shell()
                except Exception as e:
                    _log(f"shell reset failed: {e}")
                return self.get_uorb_top(timeout=timeout, force=True, _retry=False)
        # 只有非空表才缓存：预抓（_retry=False）失败时不缓存，测试时可再抓
        if table:
            self._uorb_top_cache = table
        return table

    def close(self):
        if self.master:
            try:
                self.master.close()
            except Exception:
                pass
            self.master = None

    def get_heartbeat_info(self) -> dict:
        hb = self.master.wait_heartbeat(timeout=2)
        if not hb:
            return {}
        mav_types = {0: "通用", 1: "固定翼", 2: "四旋翼", 6: "地面站", 13: "六旋翼"}
        autopilots = {0: "通用", 3: "ArduPilot", 12: "PX4"}
        return {
            "mav_type": mav_types.get(hb.type, f"未知({hb.type})"),
            "autopilot": autopilots.get(hb.autopilot, f"未知({hb.autopilot})"),
            "system_id": self.master.target_system,
        }
