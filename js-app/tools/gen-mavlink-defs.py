#!/usr/bin/env python
"""生成 app/core/mavlink-defs.js。

字段布局、CRC_EXTRA、消息长度全部由官方 MAVLink XML + pymavlink 官方生成器
（pymavlink.generator.mavparse）算出，不做任何人工记忆/猜测。

用法：
    python tools/gen-mavlink-defs.py [xml 目录]
默认 xml 目录 = pymavlink 自带的 message_definitions/v1.0（与本机 pymavlink 版本一致）。

注意：pymavlink 的 MAVXML 对 common.xml 会自动 include standard.xml / minimal.xml，
所以 common.xml 一份就覆盖 common + standard + minimal 的全部消息。
"""

import os
import sys
import json

from pymavlink.generator import mavparse

TYPE_MAP = {
    'uint8_t': 'u8',
    'uint8_t_mavlink_version': 'u8',
    'int8_t': 'i8',
    'uint16_t': 'u16',
    'int16_t': 'i16',
    'uint32_t': 'u32',
    'int32_t': 'i32',
    'uint64_t': 'u64',
    'int64_t': 'i64',
    'float': 'f32',
    'double': 'f64',
    'char': 'char',
}

# 已知 CRC_EXTRA（来自本项目早期按 pymavlink 生成代码核对过的表），用于自检。
KNOWN_CRC = {
    0: 50,    # HEARTBEAT
    20: 214,  # PARAM_REQUEST_READ
    22: 220,  # PARAM_VALUE
    23: 168,  # PARAM_SET
    24: 24,   # GPS_RAW_INT
    30: 39,   # ATTITUDE
    65: 118,  # RC_CHANNELS
    66: 148,  # REQUEST_DATA_STREAM
    76: 152,  # COMMAND_LONG
    77: 143,  # COMMAND_ACK
    105: 93,  # HIGHRES_IMU
    126: 220, # SERIAL_CONTROL
    178: 47,  # MESSAGE_INTERVAL
    253: 83,  # STATUSTEXT
}


def find_xml_dir(arg):
    if arg:
        return arg
    import pymavlink
    base = os.path.join(os.path.dirname(pymavlink.__file__), 'message_definitions', 'v1.0')
    if os.path.isfile(os.path.join(base, 'common.xml')):
        return base
    raise SystemExit('找不到 common.xml，请显式传入 xml 目录参数')


def main():
    xml_dir = find_xml_dir(sys.argv[1] if len(sys.argv) > 1 else None)

    # common.xml 自身 include 了 standard.xml / minimal.xml，但 MAVXML 不会自动展开，
    # 因此这里逐个解析后按消息 ID 合并（三个文件的消息互不重号）。
    messages = {}
    for name in ('common.xml', 'standard.xml', 'minimal.xml'):
        xml_path = os.path.join(xml_dir, name)
        if not os.path.isfile(xml_path):
            raise SystemExit('找不到 %s' % xml_path)
        xml = mavparse.MAVXML(xml_path, wire_protocol_version='2.0')
        print('解析: %s（%d 条消息）' % (xml_path, len(xml.message)))
        for m in xml.message:
            if m.id is None or m.name is None:
                continue
            messages[int(m.id)] = m

    defs = []
    for m in messages.values():
        if m.id is None or m.name is None:
            continue
        base_count = m.base_fields()
        fields = []
        for idx, f in enumerate(m.ordered_fields):
            t = TYPE_MAP.get(f.type)
            if t is None:
                raise SystemExit('未识别的字段类型: %s (%s)' % (f.type, m.name))
            fields.append({
                'n': f.name,
                't': t,
                'o': f.wire_offset,
                'l': f.wire_length,
                'a': int(f.array_length or 0),
                'x': 1 if idx >= base_count else 0,
            })
        defs.append({
            'id': int(m.id),
            'name': m.name,
            'crc': int(m.crc_extra),
            'len': int(m.wire_length),
            'minLen': int(m.wire_min_length),
            'fields': fields,
        })

    defs.sort(key=lambda d: d['id'])

    bad = []
    for d in defs:
        if d['id'] in KNOWN_CRC and KNOWN_CRC[d['id']] != d['crc']:
            bad.append((d['id'], d['name'], KNOWN_CRC[d['id']], d['crc']))
    if bad:
        print('CRC_EXTRA 与已知表不一致：')
        for b in bad:
            print('  id=%s %s 已知=%s 生成=%s' % b)
        raise SystemExit(1)
    print('CRC_EXTRA 自检通过（%d 条已知值全部一致）' % len(KNOWN_CRC))

    out_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'app', 'core', 'mavlink-defs.js')
    out_path = os.path.normpath(out_path)

    lines = []
    lines.append("'use strict';")
    lines.append('')
    lines.append('/**')
    lines.append(' * MAVLink 消息定义表（消息 ID / 名称 / CRC_EXTRA / 字段线序布局）。')
    lines.append(' *')
    lines.append(' * 由 tools/gen-mavlink-defs.py 依据官方 MAVLink XML 与 pymavlink 官方生成器生成，')
    lines.append(' * 请勿手工编辑：字段偏移与 CRC_EXTRA 一旦与官方定义不一致，帧会被直接丢弃。')
    lines.append(' *')
    lines.append(' * 字段类型：u8/i8/u16/i16/u32/i32/u64/i64/f32/f64/char')
    lines.append(' * 字段属性：n=名称 t=类型 o=线序偏移 l=字节长度 a=数组长度 x=是否扩展字段')
    lines.append(' */')
    lines.append('')
    lines.append('export const MAVLINK_DEFS = {')
    for d in defs:
        lines.append('  %d: { name: %s, crcExtra: %d, len: %d, minLen: %d, fields: [' % (
            d['id'], json.dumps(d['name']), d['crc'], d['len'], d['minLen']))
        for f in d['fields']:
            lines.append("    { n: '%s', t: '%s', o: %d, l: %d, a: %d, x: %d }," % (
                f['n'], f['t'], f['o'], f['l'], f['a'], f['x']))
        lines.append('  ] },')
    lines.append('};')
    lines.append('')
    lines.append('export const MAVLINK_DEFS_BY_NAME = Object.fromEntries(')
    lines.append('  Object.values(MAVLINK_DEFS).map((d) => [d.name, d]),')
    lines.append(');')
    lines.append('')
    with open(out_path, 'w', encoding='utf-8', newline='\n') as fp:
        fp.write('\n'.join(lines))
    print('已写出: %s（%d 条消息）' % (out_path, len(defs)))


if __name__ == '__main__':
    main()
