
<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Pixhawk 产线检测与烧录系统 V2.0.2 — 后续完整开发实施总计划</title>
<style>
:root {
  --bg:#f3f5f8;--panel:#fff;--text:#202938;--muted:#64748b;
  --line:#dce3ec;--primary:#2457c5;--primary-bg:#edf3ff;
  --green:#16794b;--green-bg:#eaf7ef;--orange:#a65b0b;
  --orange-bg:#fff5e8;--red:#b42318;--red-bg:#fff0ee;
  --code:#172033;--shadow:0 3px 14px rgba(20,35,60,.06);
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);
font-family:"Microsoft YaHei",Arial,sans-serif;line-height:1.75}
header{background:#172b4d;color:white;padding:38px 24px}
header .wrap,main{max-width:1180px;margin:auto}
header h1{font-size:28px;line-height:1.35;margin:0 0 12px}
header p{margin:5px 0;color:#d6e2f4}
main{padding:24px 18px 70px}
section{background:var(--panel);border:1px solid var(--line);
border-radius:12px;padding:24px;margin:18px 0;box-shadow:var(--shadow)}
h2{font-size:21px;margin:0 0 18px;padding-bottom:10px;border-bottom:1px solid var(--line)}
h3{font-size:17px;margin:24px 0 10px}
h4{font-size:15px;margin:18px 0 8px}
p{margin:8px 0}
small,.muted{color:var(--muted)}
table{width:100%;border-collapse:collapse;margin:12px 0;font-size:14px}
th,td{border:1px solid var(--line);padding:10px;text-align:left;vertical-align:top}
th{background:#f1f5fa}
code{font-family:Consolas,monospace;background:#eef2f7;padding:2px 5px;border-radius:4px}
pre{background:var(--code);color:#e8eef9;padding:16px;border-radius:8px;
overflow:auto;white-space:pre-wrap}
.tag{display:inline-block;padding:2px 9px;border-radius:20px;font-size:12px;font-weight:600}
.done{background:var(--green-bg);color:var(--green)}
.todo{background:var(--primary-bg);color:var(--primary)}
.warn{background:var(--orange-bg);color:var(--orange)}
.danger{background:var(--red-bg);color:var(--red)}
.callout{padding:13px 16px;border-left:4px solid var(--primary);
background:var(--primary-bg);border-radius:5px;margin:14px 0}
.warning{padding:13px 16px;border-left:4px solid #d97706;
background:var(--orange-bg);border-radius:5px;margin:14px 0}
.phase{border:1px solid var(--line);border-radius:9px;padding:17px;margin:14px 0}
.phase h3{margin-top:0}
ul,ol{padding-left:23px}
li{margin:5px 0}
.checklist li{list-style:"□  "}
footer{text-align:center;color:var(--muted);font-size:12px;padding:20px}
@media(max-width:700px){
 header h1{font-size:22px}section{padding:16px}
 table{display:block;overflow-x:auto;white-space:normal}
}
@media print{
 body{background:white}section{box-shadow:none;break-inside:avoid}
 header{background:#172b4d!important;print-color-adjust:exact}
}
</style>
</head>
<body>
<header>
<div class="wrap">
<h1>Pixhawk 产线检测与烧录系统 V2.0.2</h1>
<p>后续完整开发实施总计划 · 功能建设、实现方法、测试方法、验收标准</p>
<p>项目目标：面向工厂产线的多型号 Pixhawk 批量检测与固件烧录工具</p>
<p>计划性质：统一开发路线、按顺序实施、阶段交付、最终集中验收</p>
</div>
</header>

<main>

<section>
<h2>一、总目标与执行原则</h2>
<p>本文件统一规定后续所有开发工作的范围、实施顺序、技术要求、测试方法和验收标准。目标不是继续无限修补现有烧录功能，而是在保留已有烧录能力的基础上，尽快完成真正可用于工厂产线的检测系统。</p>

<div class="callout">
<strong>最终交付目标：</strong>
形成一套能够执行产线检测、记录检测结果、执行固件烧录、记录烧录结果、形成单台设备报告并支持连续批量生产的桌面应用。
</div>

<h3>1.1 必须遵守的执行原则</h3>
<ul>
<li><strong>一次性规划，顺序实施：</strong>所有后续工作在本文件中统一规划，但开发仍按阶段顺序执行，不允许多个任务同时修改同一套核心代码。</li>
<li><strong>减少反复审查：</strong>开发阶段只做当前改动所必需的代码定位、专项测试和必要回归，不允许每完成一个小功能就重新进行全项目审查。</li>
<li><strong>先完成核心功能：</strong>检测项目管理、检测执行、结果管理、报告和产线流程是主要建设内容，不能长期停留在烧录小问题修复。</li>
<li><strong>保持现有功能：</strong>未经明确批准，不重构已经稳定的烧录协议、设备通信和固件处理流程。</li>
<li><strong>真实与模拟分开：</strong>模拟测试通过不代表真实 Pixhawk 硬件通过。报告必须分别记录软件测试、模拟测试和真实硬件测试。</li>
<li><strong>每阶段有交付物：</strong>代码、测试结果、修改文件清单、未解决问题和下一阶段入口必须明确。</li>
<li><strong>最后统一全面测试：</strong>主要功能开发完成后，统一执行全量自动化测试、集成测试、界面检查和硬件验证。</li>
</ul>

<h3>1.2 项目范围边界</h3>
<table>
<tr><th>项目内容</th><th>执行要求</th></tr>
<tr><td>烧录功能</td><td>保留现有 IO、Main 烧录路径，完成最后必要的小修复，后续以稳定性维护为主。</td></tr>
<tr><td>检测功能</td><td>作为后续主要开发方向，建设检测项目管理、检测执行、结果记录、报告等能力。</td></tr>
<tr><td>多型号 Pixhawk</td><td>允许不同型号具有不同检测项目和不同检测能力，不能假设所有板卡接口一致。</td></tr>
<tr><td>板卡识别与兼容性</td><td>由操作人员人工确认，不开发未经确认的自动板卡识别或自动固件兼容性判定。</td></tr>
<tr><td>硬件检测结论</td><td>只对实际执行且有明确判定依据的项目给出结论；未知项目不得自动判定通过。</td></tr>
<tr><td>生产复核</td><td>板卡型号、Revision、设备身份、接口归属、固件目标和烧录前后正确性等由操作人员人工复核。</td></tr>
<tr><td>并行烧录</td><td>继续保持 IO/Main 软件互斥；不开放未经真实硬件验证的并行烧录。</td></tr>
</table>

<div class="warning">
<strong>重要边界：</strong>用户已经明确选择暂不提供相关硬件资料，暂不确认相关资料，烧录之外的相关事项由人工复核。因此不得把资料收集、自动识别、自动兼容性判断作为本轮开发前置条件，也不得把未知硬件能力写成已支持功能。
</div>
</section>

<section>
<h2>二、当前进度与已知技术基础</h2>
<p>以下进度依据此前提供的实施报告整理，不代表本文件编写者已经独立读取用户当前本地仓库。实施时必须以执行环境中的实际代码为准。</p>

<table>
<tr><th>工作项</th><th>当前状态</th><th>说明</th></tr>
<tr><td>Stage 2C-1 烧录路径审查</td><td><span class="tag done">已完成</span></td><td>已梳理四条主要烧录路径及风险。</td></tr>
<tr><td>Stage 2C-2 ST-LINK 取消治理</td><td><span class="tag done">软件层通过</span></td><td>取消请求与真实进程退出确认分离，专项和既有回归通过。</td></tr>
<tr><td>Stage 2C-3 IO/Main 互斥</td><td><span class="tag done">软件层通过</span></td><td>主进程共用资源槽、任务身份校验、迟到释放保护和 UI 联动。</td></tr>
<tr><td>Stage 2C-4 DFU 描述符超时</td><td><span class="tag done">软件层通过</span></td><td>增加控制传输超时隔离，底层 WebUSB 调用本身不能被强制取消。</td></tr>
<tr><td>P2-05 chipErase 取消响应</td><td><span class="tag done">软件层通过</span></td><td>取消检查接入 readExact/readAck；模拟专项测试通过。</td></tr>
<tr><td>P2-04 Main 串口资源释放</td><td><span class="tag warn">已有回归记录</span></td><td>此前报告回归列表包含该专项，但完整实施细节以原始报告为准。</td></tr>
<tr><td>P2-06 detectDfu 定时器治理</td><td><span class="tag todo">待完成</span></td><td>当前最后一个计划内烧录小修复。</td></tr>
<tr><td>P2-03 整板结果独立 UI</td><td><span class="tag todo">待规划整合</span></td><td>不再单独作为阻断检测开发的前置任务，纳入后续流程和结果展示阶段。</td></tr>
<tr><td>检测系统核心模块</td><td><span class="tag danger">待建设</span></td><td>本轮后续工作的主要开发内容。</td></tr>
<tr><td>真实硬件验证</td><td><span class="tag warn">未完成</span></td><td>目前的软件测试和模拟测试不能替代真实硬件验证。</td></tr>
</table>

<h3>2.1 现有烧录架构的已知信息</h3>
<ul>
<li>IO：ST-LINK 烧录路径。</li>
<li>Main：USB DFU 烧录路径。</li>
<li>Main：CubeProgrammer 烧录路径。</li>
<li>Main：串口 Bootloader 烧录路径，内部使用 <code>flashPx4</code> 和 <code>Px4Bootloader</code> 相关实现。</li>
<li>主进程已经具有烧录任务资源互斥机制，IO/Main 不能同时占用烧录资源。</li>
<li>ST-LINK 取消已引入进程退出确认机制；取消未确认时不能假装任务已经停止。</li>
<li>DFU 描述符读取已增加上层超时保护，但 WebUSB 底层调用不支持由该包装层直接取消。</li>
</ul>

<h3>2.2 已知文件位置（仅作为定位线索）</h3>
<table>
<tr><th>文件</th><th>已知职责</th></tr>
<tr><td><code>js-app/main.js</code></td><td>主进程、烧录任务、进程与资源生命周期管理。</td></tr>
<tr><td><code>js-app/preload.js</code></td><td>主进程与渲染进程通信接口。</td></tr>
<tr><td><code>js-app/app/views/flash.js</code></td><td>烧录页面、用户操作和任务状态展示。</td></tr>
<tr><td><code>js-app/app/core/dfu.js</code></td><td>USB DFU 相关通信和烧录实现。</td></tr>
<tr><td><code>js-app/app/core/px4boot.js</code></td><td>PX4 Bootloader 协议相关实现。</td></tr>
<tr><td><code>js-app/tools/</code></td><td>现有自动化测试及专项测试。</td></tr>
</table>
<p class="muted">上述路径不代表检测模块必然存在于这些文件中。检测模块的实际位置应在检测开发启动时定点确认，不得据此虚构目录、接口或数据结构。</p>
</section>

<section>
<h2>三、总体开发路线图</h2>
<p>所有阶段统一纳入本路线图，按照顺序持续推进。每个阶段内部一次只实施一个明确任务，完成后继续下一项，不在阶段之间反复进行无关的全项目审查。</p>

<div class="phase">
<h3>阶段 A：完成最后的烧录收尾</h3>
<p><span class="tag todo">当前阶段</span></p>
<ol>
<li>A-01：完成 P2-06 detectDfu 定时器生命周期治理。</li>
<li>A-02：确认 P2-04、P2-05、2C-2、2C-3、2C-4 的测试记录和统计口径，形成烧录现状基线。</li>
<li>A-03：记录 P2-03 整板结果展示缺口，暂不阻断检测系统开发。</li>
</ol>
<p><strong>阶段出口：</strong>烧录小修复停止扩张。除非出现影响核心功能的真实阻断问题，否则不再追加非阻断性烧录优化。</p>
</div>

<div class="phase">
<h3>阶段 B：检测系统基础架构</h3>
<p><span class="tag todo">核心开发</span></p>
<ol>
<li>B-01：定点确认检测模块现状、项目结构和已有通信能力。</li>
<li>B-02：建立检测项目的数据模型和统一接口。</li>
<li>B-03：建立检测任务生命周期、状态管理和取消机制。</li>
<li>B-04：建立检测结果存储、日志和错误模型。</li>
</ol>
<p><strong>阶段出口：</strong>检测系统有统一的数据模型、任务入口、状态流转和结果出口。</p>
</div>

<div class="phase">
<h3>阶段 C：检测项目管理</h3>
<p><span class="tag todo">核心开发</span></p>
<ol>
<li>C-01：检测项目列表和项目详情。</li>
<li>C-02：检测项目配置和参数管理。</li>
<li>C-03：不同产品型号的检测项目配置集合。</li>
<li>C-04：检测项目启用、停用、顺序和版本管理。</li>
</ol>
<p><strong>阶段出口：</strong>操作人员可以选择适用的检测方案，查看每个项目的检测要求和执行条件。</p>
</div>

<div class="phase">
<h3>阶段 D：检测执行引擎</h3>
<p><span class="tag todo">核心开发</span></p>
<ol>
<li>D-01：单项检测执行器和统一执行接口。</li>
<li>D-02：检测步骤串行调度、超时、取消和异常处理。</li>
<li>D-03：检测过程实时状态、进度和日志。</li>
<li>D-04：检测结果判定、失败原因和人工复核状态。</li>
<li>D-05：检测任务重试和资源释放机制。</li>
</ol>
<p><strong>阶段出口：</strong>检测任务能够稳定运行，状态准确，取消可靠，结果可追溯。</p>
</div>

<div class="phase">
<h3>阶段 E：检测项目落地</h3>
<p><span class="tag todo">核心开发</span></p>
<ol>
<li>E-01：根据当前代码和实际接口能力，确定第一批可实施检测项目。</li>
<li>E-02：逐项实现第一批检测项目。</li>
<li>E-03：为每项检测建立正常、失败、超时、断开和异常测试。</li>
<li>E-04：逐项接入检测执行引擎和结果存储。</li>
</ol>
<p><strong>阶段出口：</strong>至少一组真实具备执行条件的检测项目形成可操作、可测试、可追溯的闭环。</p>
</div>

<div class="phase">
<h3>阶段 F：生产操作界面和批量流程</h3>
<p><span class="tag todo">核心开发</span></p>
<ol>
<li>F-01：单台设备检测工作台。</li>
<li>F-02：检测过程实时展示和异常提示。</li>
<li>F-03：人工复核操作和确认记录。</li>
<li>F-04：检测完成后的烧录入口和操作流程衔接。</li>
<li>F-05：整板 IO/Main/整板结果展示，整合原 P2-03 需求。</li>
<li>F-06：批量生产任务、设备队列和连续作业流程。</li>
</ol>
<p><strong>阶段出口：</strong>操作人员能够按照统一流程连续完成检测、人工复核和烧录。</p>
</div>

<div class="phase">
<h3>阶段 G：结果、日志与生产报告</h3>
<p><span class="tag todo">核心开发</span></p>
<ol>
<li>G-01：单台设备完整检测记录。</li>
<li>G-02：检测和烧录结果统一归档。</li>
<li>G-03：生产报告生成与导出。</li>
<li>G-04：历史记录查询、筛选和追溯。</li>
<li>G-05：失败设备的重新检测和重新烧录记录。</li>
</ol>
<p><strong>阶段出口：</strong>每台设备的检测、人工复核、烧录和最终结论均能追溯。</p>
</div>

<div class="phase">
<h3>阶段 H：最终集成与验收</h3>
<p><span class="tag todo">最终验收</span></p>
<ol>
<li>H-01：检测模块全量自动化测试。</li>
<li>H-02：检测、烧录和结果管理集成测试。</li>
<li>H-03：界面与连续操作测试。</li>
<li>H-04：真实硬件测试。</li>
<li>H-05：产线连续运行和异常恢复测试。</li>
<li>H-06：最终问题修复、版本固化和交付验收。</li>
</ol>
<p><strong>阶段出口：</strong>形成可交付的产线检测与烧录软件版本，并明确真实硬件验证覆盖范围。</p>
</div>
</section>

<section>
<h2>四、阶段 A：烧录收尾实施细则</h2>

<h3>A-01：P2-06 detectDfu 定时器生命周期治理</h3>
<p><strong>目标：</strong>解决 <code>detectDfu</code> 中 1800ms 定时器没有被统一跟踪的问题，防止设备检测流程结束后定时器继续触发，导致迟到回调、重复结算或资源状态混乱。</p>

<h4>实施步骤</h4>
<ol>
<li>只定位 <code>detectDfu</code> 函数及其直接调用者、定时器回调和相关测试，不重新审查全部烧录代码。</li>
<li>确认 1800ms 定时器的用途、触发条件、清理时机以及与 USB 设备检测流程的关系。</li>
<li>确定定时器是否需要在正常完成、异常、取消、超时、设备断开等路径清理。</li>
<li>使用与现有代码风格一致的定时器句柄管理方式。</li>
<li>在任务已经结束后，迟到的定时器回调不得修改已经结算的任务状态。</li>
<li>确保清理操作可重复执行，不因重复清理引发新的异常。</li>
<li>不改变正常 DFU 设备识别流程、设备选择规则和烧录协议。</li>
</ol>

<h4>专项测试</h4>
<table>
<tr><th>编号</th><th>测试场景</th><th>预期结果</th></tr>
<tr><td>A06-T01</td><td>定时器正常触发</td><td>原有检测行为不变。</td></tr>
<tr><td>A06-T02</td><td>定时器触发前检测成功</td><td>定时器被清理，迟到回调不执行有效业务。</td></tr>
<tr><td>A06-T03</td><td>定时器触发前检测失败</td><td>任务正确结算，定时器不会污染结果。</td></tr>
<tr><td>A06-T04</td><td>定时器触发前用户取消</td><td>取消状态保持，迟到回调不覆盖取消结果。</td></tr>
<tr><td>A06-T05</td><td>设备中途断开</td><td>检测结束，定时器生命周期正确清理。</td></tr>
<tr><td>A06-T06</td><td>重复执行清理</td><td>无重复结算、无未处理异常。</td></tr>
<tr><td>A06-T07</td><td>新旧任务连续执行</td><td>旧任务回调不能影响新任务。</td></tr>
</table>

<h4>验收条件</h4>
<ul class="checklist">
<li>定时器在所有终止路径得到正确管理。</li>
<li>迟到回调不能修改已结算状态。</li>
<li>正常 DFU 检测行为没有回归。</li>
<li>专项测试全部通过。</li>
<li>修改范围限定在必要代码和对应测试。</li>
</ul>

<h3>A-02：烧录基线整理</h3>
<p>该项只整理已有实施记录和测试统计，不借机扩展烧录功能。</p>
<ul>
<li>统一记录各专项测试套件的真实名称、数量和结果。</li>
<li>检查报告中“套件总数”和实际列出的套件数量是否一致。</li>
<li>明确区分专项测试、回归测试、smoke 测试，避免重复计数。</li>
<li>记录四条烧录路径的当前软件状态和未完成的真实硬件验证事项。</li>
<li>记录 IO/Main 互斥机制和 NRST 并行风险状态。</li>
</ul>
<p><strong>验收：</strong>形成一份准确的烧录基线记录。此任务不要求重新运行全部测试，也不要求修改已经通过的烧录代码。</p>

<h3>A-03：烧录收尾停止条件</h3>
<ul>
<li>P2-06 完成后，停止非阻断性烧录小修复。</li>
<li>不为追求“所有问题清零”而继续扩张烧录任务。</li>
<li>整板结果 UI 纳入后续检测与烧录流程整合。</li>
<li>只有发现实际阻止检测系统开发或造成数据安全风险的问题，才允许插入必要修复。</li>
</ul>
</section>

<section>
<h2>五、阶段 B：检测系统基础架构</h2>

<h3>B-01：定点确认检测模块现状</h3>
<p><strong>目标：</strong>为后续检测系统开发找到真实代码入口和已有能力，不进行全仓库重新审查。</p>

<h4>只允许检查以下内容</h4>
<ul>
<li>现有检测相关页面、组件和路由。</li>
<li>现有检测相关核心模块、通信接口和数据模型。</li>
<li>检测按钮或操作入口对应的调用链。</li>
<li>已有测试中与检测功能直接相关的测试。</li>
<li>现有应用的数据持久化方式和日志入口，仅在检测模块需要时查看。</li>
</ul>

<h4>必须输出的盘点结果</h4>
<table>
<tr><th>盘点对象</th><th>必须说明</th></tr>
<tr><td>页面入口</td><td>检测页面在哪里，用户如何进入。</td></tr>
<tr><td>执行入口</td><td>检测动作由哪个函数启动，调用链如何流转。</td></tr>
<tr><td>通信能力</td><td>现有串口、USB、I2C、SPI 等能力是否已有实现；没有证据的能力标记为未知。</td></tr>
<tr><td>数据模型</td><td>当前是否已有检测项目、检测任务和结果结构。</td></tr>
<tr><td>测试基础</td><td>已有测试如何运行，哪些可以复用。</td></tr>
<tr><td>缺失项</td><td>只列出实现第一批检测项目所需的关键缺口。</td></tr>
</table>

<p><strong>明确禁止：</strong>重新审查整个烧录系统、重新梳理全部项目代码、重做全项目架构设计、要求用户重复提供已经存在的项目资料。</p>

<h3>B-02：统一检测数据模型</h3>
<p><strong>目标：</strong>让不同检测项目使用统一结构，避免每新增一个检测项目就重新设计一套任务、状态和结果处理逻辑。</p>

<h4>建议的数据实体</h4>
<p>以下为逻辑模型，实际字段和存储格式必须适配现有项目架构，不能为了套用模型而大规模重构。</p>

<pre>
InspectionPlan
  id
  name
  version
  productType
  enabled
  steps[]

InspectionStep
  id
  name
  description
  executorType
  parameters
  timeout
  required
  sortOrder

InspectionTask
  taskId
  planId
  operatorConfirmedInfo
  startTime
  endTime
  status
  currentStep
  results[]

InspectionResult
  stepId
  status
  startedAt
  finishedAt
  duration
  measuredValues
  expectedValues
  errorCode
  errorMessage
  operatorReview
  logs[]

OperatorReview
  status
  operator
  timestamp
  comment
</pre>

<h4>状态设计</h4>
<table>
<tr><th>状态</th><th>含义</th></tr>
<tr><td>NOT_STARTED</td><td>尚未开始。</td></tr>
<tr><td>QUEUED</td><td>等待执行。</td></tr>
<tr><td>RUNNING</td><td>正在执行。</td></tr>
<tr><td>PASS</td><td>有明确判据且检测通过。</td></tr>
<tr><td>FAIL</td><td>有明确判据且检测失败。</td></tr>
<tr><td>WARNING</td><td>存在警告，但不直接等同于失败或通过。</td></tr>
<tr><td>SKIPPED</td><td>按方案跳过。</td></tr>
<tr><td>CANCELLED</td><td>用户取消。</td></tr>
<tr><td>TIMEOUT</td><td>超过规定执行时间。</td></tr>
<tr><td>ERROR</td><td>执行过程出现异常。</td></tr>
<tr><td>REVIEW_REQUIRED</td><td>需要人工复核，不能自动给出最终通过结论。</td></tr>
</table>

<p>实际项目可以根据现有架构调整枚举名称，但必须保证状态含义清楚，不能将未执行、跳过、失败和人工复核混为一类。</p>

<h4>数据模型验收</h4>
<ul class="checklist">
<li>能够描述一个检测方案。</li>
<li>能够描述多个检测步骤及顺序。</li>
<li>能够描述单次检测任务。</li>
<li>能够保存每个步骤的独立结果。</li>
<li>能够区分通过、失败、异常、超时、取消和人工复核。</li>
<li>不依赖自动识别板卡才能创建检测任务。</li>
<li>能够兼容不同产品型号使用不同检测方案。</li>
</ul>

<h3>B-03：检测任务生命周期</h3>
<p>建立统一的任务执行入口，建议采用以下生命周期：</p>
<pre>
创建任务
  ↓
检查方案有效性
  ↓
操作员确认检测对象和必要条件
  ↓
任务进入 QUEUED
  ↓
执行步骤
  ├── 单项通过 → 下一步骤
  ├── 单项失败 → 按方案决定继续或停止
  ├── 超时 → 记录 TIMEOUT
  ├── 异常 → 记录 ERROR
  └── 用户取消 → 进入取消清理
  ↓
汇总结果
  ↓
保存任务与步骤记录
  ↓
任务结束
</pre>

<h4>必须具备的保护</h4>
<ul>
<li>同一检测任务只能结算一次。</li>
<li>旧任务的迟到回调不能修改新任务状态。</li>
<li>取消操作必须有明确的执行结果，不能点击后立即伪装成已停止。</li>
<li>任务结束后必须清理定时器、监听器、通信句柄和临时资源。</li>
<li>通信资源必须有明确的所有权，禁止不同任务互相关闭对方资源。</li>
<li>检测与烧录不能在资源冲突时同时操作同一设备接口。</li>
<li>任务异常必须有可追踪的错误信息。</li>
</ul>

<h3>B-04：结果和日志基础能力</h3>
<ul>
<li>每次检测任务生成唯一任务标识。</li>
<li>每个检测步骤有独立的开始时间、结束时间和结果。</li>
<li>保留原始测量值，不能只保存最终 PASS/FAIL。</li>
<li>保存失败原因、异常信息和人工复核内容。</li>
<li>日志按任务和步骤关联。</li>
<li>程序意外退出后，不能把未完成任务伪装成成功。</li>
</ul>
</section>

<section>
<h2>六、阶段 C：检测项目管理</h2>

<h3>C-01：检测项目列表和详情</h3>
<p><strong>目标：</strong>操作人员能够查看可用检测项目、项目说明、执行条件和适用方案。</p>

<h4>界面要求</h4>
<ul>
<li>显示检测项目名称、说明、启用状态和适用方案。</li>
<li>显示项目执行前置条件。</li>
<li>显示是否需要操作员确认。</li>
<li>显示检测结果判定方式。</li>
<li>显示当前项目是否具备真实执行能力。</li>
</ul>

<p>不得仅凭项目名称显示“支持”。没有实现执行器或没有可用接口的项目应明确显示为未实现、不可执行或待人工复核。</p>

<h3>C-02：检测参数配置</h3>
<p>每个检测项目应定义参数名称、数据类型、默认值、允许范围、单位、是否必填和验证规则。</p>
<p>参数验证必须在执行前完成。无效参数不得进入检测执行阶段。</p>

<h3>C-03：不同型号检测方案</h3>
<ul>
<li>一个产品型号可以关联一个或多个检测方案。</li>
<li>不同型号可以使用不同检测步骤。</li>
<li>同一型号可以有不同生产阶段的方案。</li>
<li>操作人员必须人工选择或确认适用方案。</li>
<li>方案修改应保留版本信息，历史记录必须能追溯到当时使用的方案版本。</li>
</ul>

<h3>C-04：项目顺序与启停</h3>
<p>支持调整检测项目顺序、启用和停用。已生成的历史任务不能因为当前方案变化而改变其历史步骤内容。</p>

<h3>阶段 C 测试方法</h3>
<table>
<tr><th>测试</th><th>操作</th><th>预期结果</th></tr>
<tr><td>项目加载</td><td>打开项目列表</td><td>项目完整显示，状态正确。</td></tr>
<tr><td>方案切换</td><td>切换不同型号方案</td><td>项目集合和顺序正确变化。</td></tr>
<tr><td>参数校验</td><td>输入非法参数</td><td>禁止执行并指出具体错误。</td></tr>
<tr><td>项目停用</td><td>停用某个项目</td><td>新任务不再执行该项目。</td></tr>
<tr><td>历史版本</td><td>修改方案后查看旧任务</td><td>旧任务仍显示原方案内容。</td></tr>
<tr><td>空方案</td><td>选择没有有效步骤的方案</td><td>阻止执行或按明确规则提示。</td></tr>
</table>
</section>

<section>
<h2>七、阶段 D：检测执行引擎</h2>

<h3>D-01：单项检测执行器接口</h3>
<p>检测执行器负责具体检测动作，执行引擎负责任务调度和状态管理。二者必须分离。</p>

<p>建议的逻辑接口：</p>
<pre>
InspectionExecutor
  validate(parameters, context)
  execute(parameters, context)
  cancel(taskId)
  cleanup(taskId)
</pre>

<p>实际接口名称以现有项目风格为准。执行器至少需要明确：</p>
<ul>
<li>输入参数和设备上下文。</li>
<li>检测开始和结束。</li>
<li>检测结果和原始数据。</li>
<li>错误类型及错误信息。</li>
<li>超时和取消行为。</li>
<li>资源释放行为。</li>
</ul>

<h3>D-02：步骤调度</h3>
<ul>
<li>按方案顺序执行，默认不并行操作同一设备资源。</li>
<li>每个步骤有独立超时设置。</li>
<li>支持失败后停止或继续，但必须由方案明确规定。</li>
<li>步骤之间不得遗留上一步的监听器、定时器或句柄。</li>
<li>执行下一步骤前检查任务是否已经取消。</li>
</ul>

<h3>D-03：实时进度和日志</h3>
<p>实时展示当前步骤、整体进度、已完成步骤、失败步骤、当前操作说明和必要的测量信息。</p>
<p>进度不能通过简单增加百分比伪造。应基于实际步骤数量和执行状态计算。</p>

<h3>D-04：结果判定</h3>
<p>每个检测项目必须有明确的判定依据。判定依据可以是数值范围、通信响应、状态码、操作员确认或其他实际可验证条件。</p>
<ul>
<li>有明确判据且满足条件：PASS。</li>
<li>有明确判据且不满足条件：FAIL。</li>
<li>无可靠自动判据：REVIEW_REQUIRED。</li>
<li>未执行或跳过：SKIPPED，不得显示 PASS。</li>
<li>测量数据缺失：不得自动当作通过。</li>
<li>执行器异常：ERROR，不得伪装为硬件 FAIL。</li>
</ul>

<h3>D-05：重试与资源管理</h3>
<ul>
<li>只有适合重试的步骤才允许重试。</li>
<li>重试前必须确认上一次操作已经结束或资源已经安全释放。</li>
<li>记录重试次数、原因和每次执行结果。</li>
<li>不能因重试覆盖原始失败记录。</li>
<li>对可能改变硬件状态的操作，必须明确是否允许重试。</li>
</ul>

<h3>阶段 D 测试矩阵</h3>
<table>
<tr><th>场景</th><th>验证重点</th></tr>
<tr><td>正常执行</td><td>步骤顺序和状态转换正确。</td></tr>
<tr><td>步骤失败</td><td>停止或继续策略符合方案。</td></tr>
<tr><td>执行超时</td><td>任务状态正确，资源得到清理。</td></tr>
<tr><td>用户取消</td><td>取消信号传递到执行器，结束状态真实可靠。</td></tr>
<tr><td>设备断开</td><td>通信错误被识别，任务不误报通过。</td></tr>
<tr><td>重复启动</td><td>同一资源不会出现冲突执行。</td></tr>
<tr><td>旧任务迟到回调</td><td>不能影响新任务。</td></tr>
<tr><td>清理异常</td><td>记录清理失败，不伪造资源已释放。</td></tr>
<tr><td>程序退出</td><td>未完成任务不能被恢复成成功。</td></tr>
</table>
</section>

<section>
<h2>八、阶段 E：第一批检测项目落地</h2>

<div class="warning">
<strong>本阶段最重要的约束：</strong>目前没有足够资料证明所有 Pixhawk 型号具备完全相同的测试接口。不得预先编造支持的检测项目、接口能力、判定阈值或硬件接线。第一批项目必须从现有代码已经具备的接口和能够实际验证的硬件能力中选择。
</div>

<h3>E-01：建立检测项目候选清单</h3>
<p>依据 B-01 的实际盘点结果，形成候选表。每个项目必须填写以下内容：</p>
<table>
<tr><th>字段</th><th>说明</th></tr>
<tr><td>项目名称</td><td>检测项目的准确名称。</td></tr>
<tr><td>适用型号</td><td>有依据的适用型号；未知则标记待人工确认。</td></tr>
<tr><td>接口依赖</td><td>实际需要的接口和资源。</td></tr>
<tr><td>执行方式</td><td>自动执行、人工操作、人工复核或组合方式。</td></tr>
<tr><td>输入条件</td><td>需要的参数、连接状态和操作前提。</td></tr>
<tr><td>判定依据</td><td>测量范围、响应条件或人工确认规则。</td></tr>
<tr><td>失败表现</td><td>明确失败条件及可识别的异常。</td></tr>
<tr><td>测试手段</td><td>模拟测试、测试设备或真实板卡。</td></tr>
<tr><td>实现状态</td><td>已有、可复用、待开发或当前不可实现。</td></tr>
</table>

<h3>E-02：第一批项目的选择原则</h3>
<ol>
<li>优先选择现有项目已经具备通信入口和基础能力的项目。</li>
<li>优先选择结果容易验证、判定依据清楚的项目。</li>
<li>优先选择能够通过模拟设备完成大部分软件测试的项目。</li>
<li>需要额外硬件或接线但当前无法确认的项目，先标记待确认，不虚构实现。</li>
<li>不要为了让项目列表看起来丰富而加入没有执行能力的项目。</li>
</ol>

<h3>E-03：逐项开发标准</h3>
<p>每一个检测项目都必须完成以下工作：</p>
<ol>
<li>明确检测目的和适用范围。</li>
<li>明确输入参数、执行条件和接口依赖。</li>
<li>实现独立执行器。</li>
<li>接入统一检测任务引擎。</li>
<li>实现正常结果和失败结果记录。</li>
<li>实现超时、取消、异常和资源释放。</li>
<li>编写该项目的专项测试。</li>
<li>通过模拟测试后，才进入真实硬件验证。</li>
</ol>

<h3>E-04：检测项目专项测试模板</h3>
<table>
<tr><th>编号</th><th>测试场景</th><th>必须验证的内容</th></tr>
<tr><td>TEST-01</td><td>正常输入</td><td>得到符合预期的测量值或响应。</td></tr>
<tr><td>TEST-02</td><td>异常输入</td><td>输入校验阻止非法执行。</td></tr>
<tr><td>TEST-03</td><td>设备无响应</td><td>在规定时间内超时并记录原因。</td></tr>
<tr><td>TEST-04</td><td>设备断开</td><td>检测任务进入正确异常状态。</td></tr>
<tr><td>TEST-05</td><td>判据边界</td><td>阈值边界的判定符合定义。</td></tr>
<tr><td>TEST-06</td><td>取消执行</td><td>任务正确停止并释放资源。</td></tr>
<tr><td>TEST-07</td><td>重复执行</td><td>无监听器泄漏、状态污染或资源冲突。</td></tr>
<tr><td>TEST-08</td><td>结果保存</td><td>原始数据、判定和日志完整保存。</td></tr>
<tr><td>TEST-09</td><td>人工复核</td><td>未复核时不能误报最终通过。</td></tr>
</table>
</section>

<section>
<h2>九、阶段 F：产线操作界面与检测烧录流程</h2>

<h3>F-01：单台设备检测工作台</h3>
<p>建议将单台设备的产线操作集中到一个工作台，减少操作人员在多个页面间切换。</p>

<h4>工作台至少包含</h4>
<ul>
<li>操作人员人工确认的设备信息。</li>
<li>当前选择的检测方案及版本。</li>
<li>检测项目列表和执行状态。</li>
<li>当前执行步骤及实时进度。</li>
<li>检测数据和异常信息。</li>
<li>人工复核入口。</li>
<li>检测完成后的烧录入口。</li>
<li>整板最终结果和报告入口。</li>
</ul>

<h3>F-02：检测执行过程展示</h3>
<ul>
<li>未执行、执行中、通过、失败、超时、取消、待复核等状态必须明显区分。</li>
<li>失败时显示具体项目和错误原因。</li>
<li>不允许只显示“检测失败”而没有失败位置。</li>
<li>不允许任务已经结束但 UI 仍显示正在执行。</li>
<li>不允许 UI 点击取消后立即显示“已取消”，而后台任务仍在运行。</li>
</ul>

<h3>F-03：人工复核</h3>
<p>对本项目明确由人工复核的内容，提供可追溯的确认流程。</p>
<ul>
<li>复核对象必须明确。</li>
<li>复核操作必须记录操作员、时间和结果。</li>
<li>必要时允许填写备注。</li>
<li>没有完成必要复核时，整板最终状态不能显示无条件 PASS。</li>
<li>人工复核不能修改或覆盖自动检测原始数据。</li>
</ul>

<h3>F-04：检测到烧录衔接</h3>
<p>检测与烧录应通过清晰的任务流程连接，而不是将两套执行逻辑混合。</p>
<pre>
选择设备与检测方案
      ↓
人工确认
      ↓
执行检测
      ↓
检测结果汇总
      ↓
必要人工复核
      ↓
操作员确认烧录目标
      ↓
执行现有烧录流程
      ↓
烧录结果汇总
      ↓
整板结果展示
      ↓
生成生产记录
</pre>

<p>烧录前的板卡型号、Revision、接口归属、固件目标和兼容性由操作人员确认。软件不得根据不完整信息自动猜测目标。</p>

<h3>F-05：整板结果 UI（原 P2-03）</h3>
<p>整板结果必须独立展示，不只依赖日志文本。</p>
<table>
<tr><th>区域</th><th>显示内容</th></tr>
<tr><td>IO</td><td>IO 检测结果、IO 烧录结果、必要的错误信息。</td></tr>
<tr><td>Main</td><td>Main 检测结果、Main 烧录结果、必要的错误信息。</td></tr>
<tr><td>检测汇总</td><td>全部检测项目的执行结果和人工复核状态。</td></tr>
<tr><td>烧录汇总</td><td>各烧录任务的状态和最终结果。</td></tr>
<tr><td>整板结论</td><td>根据实际完成情况给出通过、失败、待复核或未完成。</td></tr>
</table>

<p>整板状态聚合必须遵循以下原则：</p>
<ul>
<li>任一必检项失败，整板不能显示 PASS。</li>
<li>必检项未执行，整板不能显示 PASS。</li>
<li>有必需人工复核未完成，整板显示待复核。</li>
<li>烧录任务未确认停止，不得显示已完成。</li>
<li>IO/Main 状态不能互相覆盖。</li>
</ul>

<h3>F-06：批量生产流程</h3>
<p>在单台设备闭环稳定后，再建设批量生产队列。</p>
<ul>
<li>支持连续创建多台设备任务。</li>
<li>每台设备拥有独立任务编号和完整结果。</li>
<li>每台设备的检测、复核和烧录状态互相隔离。</li>
<li>同一物理设备的资源不能被多个任务同时占用。</li>
<li>批量任务中单台失败不能污染其他设备记录。</li>
<li>支持暂停后续任务、停止当前任务和查看异常设备。</li>
<li>批量处理不能绕过人工确认步骤。</li>
</ul>

<h3>阶段 F 测试</h3>
<ul>
<li>单台设备完整操作流程测试。</li>
<li>检测失败后禁止错误进入烧录流程。</li>
<li>人工复核未完成时最终状态正确。</li>
<li>IO/Main 结果分别展示且汇总正确。</li>
<li>取消检测和取消烧录时 UI 与后台状态一致。</li>
<li>两台设备连续操作时任务数据隔离。</li>
<li>一台设备失败不影响另一台设备记录。</li>
</ul>
</section>

<section>
<h2>十、阶段 G：结果、日志与生产报告</h2>

<h3>G-01：单台设备完整记录</h3>
<p>每台设备的记录应至少包括：</p>
<ul>
<li>任务唯一编号。</li>
<li>操作人员人工确认的信息。</li>
<li>检测方案名称和版本。</li>
<li>检测开始和结束时间。</li>
<li>每个检测项目的执行状态、原始数据和判定。</li>
<li>人工复核记录。</li>
<li>烧录目标和烧录执行结果。</li>
<li>错误信息、日志和重试记录。</li>
<li>最终整板结论。</li>
</ul>

<h3>G-02：数据持久化</h3>
<ul>
<li>明确数据存储方案，优先复用现有项目存储技术。</li>
<li>保存失败时明确告知操作人员。</li>
<li>不能在保存失败时显示“报告已生成”。</li>
<li>程序异常退出后保留已完成步骤的数据。</li>
<li>任务记录应避免因重复点击而重复创建。</li>
</ul>

<h3>G-03：生产报告</h3>
<p>报告至少包含设备信息、检测方案、检测结果、人工复核、烧录信息、最终结论和必要日志摘要。</p>
<p>报告必须能区分：</p>
<ul>
<li>真实硬件测试结果。</li>
<li>模拟测试结果。</li>
<li>人工复核结果。</li>
<li>未执行或未验证项目。</li>
</ul>

<h3>G-04：历史查询</h3>
<ul>
<li>按任务编号查询。</li>
<li>按人工录入的设备信息查询。</li>
<li>按时间范围查询。</li>
<li>按最终状态筛选。</li>
<li>查看单台设备完整执行详情。</li>
<li>导出报告时保留原始记录关联。</li>
</ul>

<h3>G-05：失败设备重试记录</h3>
<p>重新检测或重新烧录必须生成新的执行记录，并关联原始任务。不能直接覆盖原失败数据。</p>
</section>

<section>
<h2>十一、阶段 H：最终集成测试与产线验收</h2>

<h3>H-01：自动化测试</h3>
<p>所有主要功能开发完成后，统一运行全量自动化测试。</p>
<p>测试范围包括：</p>
<ul>
<li>检测数据模型和参数验证。</li>
<li>检测任务状态管理。</li>
<li>检测执行器及步骤调度。</li>
<li>超时、取消、异常和资源清理。</li>
<li>检测结果保存和历史查询。</li>
<li>报告生成。</li>
<li>检测与烧录流程衔接。</li>
<li>已有四条烧录路径的必要回归。</li>
<li>IO/Main 互斥机制。</li>
</ul>

<h3>H-02：集成测试</h3>
<table>
<tr><th>编号</th><th>测试场景</th><th>验收要求</th></tr>
<tr><td>H02-01</td><td>完整检测流程</td><td>检测任务从创建到结果归档完整闭环。</td></tr>
<tr><td>H02-02</td><td>检测失败</td><td>失败位置、原因和结果正确保存。</td></tr>
<tr><td>H02-03</td><td>检测后烧录</td><td>按流程执行，人工确认环节不可绕过。</td></tr>
<tr><td>H02-04</td><td>烧录失败</td><td>整板结论正确，失败记录完整。</td></tr>
<tr><td>H02-05</td><td>中途取消</td><td>当前任务结束状态真实可靠。</td></tr>
<tr><td>H02-06</td><td>设备断开</td><td>通信异常被正确识别和记录。</td></tr>
<tr><td>H02-07</td><td>连续多台设备</td><td>任务和结果不串台。</td></tr>
<tr><td>H02-08</td><td>程序异常退出</td><td>未完成任务不会伪装成成功。</td></tr>
<tr><td>H02-09</td><td>历史报告</td><td>可以准确恢复任务的检测和烧录信息。</td></tr>
</table>

<h3>H-03：界面测试</h3>
<ul>
<li>页面布局和信息层级清晰。</li>
<li>状态颜色和文字含义一致。</li>
<li>按钮禁用条件正确。</li>
<li>异常提示可以指导操作人员定位问题。</li>
<li>长时间执行时界面不会卡死。</li>
<li>连续操作不会出现旧状态残留。</li>
</ul>

<h3>H-04：真实硬件测试</h3>
<p>真实硬件测试必须使用实际 Pixhawk 板卡和真实接口完成。模拟器和 Mock 只能验证软件逻辑。</p>
<p>真实测试记录必须写明：</p>
<ul>
<li>实际测试的板卡型号和人工确认的版本信息。</li>
<li>实际连接方式。</li>
<li>测试项目和使用的设备。</li>
<li>执行结果及原始测量数据。</li>
<li>失败现象和复现步骤。</li>
<li>是否覆盖烧录和取消等关键路径。</li>
</ul>

<h3>H-05：产线连续运行测试</h3>
<ul>
<li>连续执行多台设备检测。</li>
<li>连续执行检测与烧录流程。</li>
<li>模拟设备断开和操作员取消。</li>
<li>验证失败设备不会污染后续任务。</li>
<li>验证任务记录完整保存。</li>
<li>验证应用长时间运行后资源没有持续泄漏。</li>
</ul>

<h3>H-06：最终交付验收</h3>
<p>最终交付必须提供：</p>
<ol>
<li>完整源代码变更清单。</li>
<li>最终版本和构建信息。</li>
<li>自动化测试结果。</li>
<li>集成测试结果。</li>
<li>真实硬件验证记录。</li>
<li>已知限制和未完成事项。</li>
<li>操作说明和产线使用流程。</li>
<li>生产报告示例。</li>
</ol>
</section>

<section>
<h2>十二、统一开发质量要求</h2>

<h3>12.1 任务与状态管理</h3>
<ul>
<li>任务必须有唯一 ID。</li>
<li>任务状态必须由真实执行结果驱动。</li>
<li>同一任务只能结算一次。</li>
<li>异步迟到回调必须检查任务身份。</li>
<li>取消请求与任务实际停止必须区分。</li>
<li>资源未确认释放时不能报告资源已释放。</li>
</ul>

<h3>12.2 设备通信</h3>
<ul>
<li>通信超时必须明确配置。</li>
<li>设备断开必须有明确错误路径。</li>
<li>串口、USB 等资源应有统一所有权管理。</li>
<li>同一物理资源不得被无关任务同时占用。</li>
<li>协议数据和原始响应应保留必要的诊断信息。</li>
</ul>

<h3>12.3 数据正确性</h3>
<ul>
<li>原始数据和最终判定分开保存。</li>
<li>不得把空数据、无响应或未执行判定为通过。</li>
<li>历史任务不受新方案修改影响。</li>
<li>报告数据必须与实际任务记录一致。</li>
<li>模拟测试数据必须标明来源。</li>
</ul>

<h3>12.4 代码修改范围</h3>
<ul>
<li>优先最小化修改范围。</li>
<li>不得擅自重写现有稳定烧录模块。</li>
<li>不得清理、覆盖或重置用户已有工作区修改。</li>
<li>不得擅自切换分支、提交或推送。</li>
<li>修改共享接口时，必须检查直接调用方和必要的兼容性。</li>
<li>新增功能优先通过新模块接入，不把所有逻辑堆入一个页面文件。</li>
</ul>
</section>

<section>
<h2>十三、统一测试策略：开发时少量测试，最终集中全面测试</h2>

<h3>13.1 每个任务开发阶段必须执行</h3>
<ol>
<li>检查当前改动文件的语法或类型错误。</li>
<li>执行本任务对应的专项测试。</li>
<li>执行直接受影响模块的必要回归。</li>
<li>检查任务状态、异常路径和资源清理。</li>
<li>确认没有修改任务范围之外的文件。</li>
</ol>

<h3>13.2 开发阶段不要求执行</h3>
<ul>
<li>每次改动都运行全项目所有测试。</li>
<li>每次任务都重新审查全部烧录模块。</li>
<li>每次任务都重新审查完整项目架构。</li>
<li>与当前改动无关的大范围性能测试。</li>
</ul>

<h3>13.3 最终阶段统一执行</h3>
<p>在 H 阶段统一执行完整测试矩阵，并集中处理系统性问题。若出现会影响后续开发的阻断问题，应在当前任务内解决，不必机械等待到最终阶段。</p>

<h3>13.4 测试结果必须区分</h3>
<table>
<tr><th>类别</th><th>含义</th></tr>
<tr><td>语法测试</td><td>代码语法和基础加载检查。</td></tr>
<tr><td>单元测试</td><td>独立函数和模块逻辑。</td></tr>
<tr><td>专项测试</td><td>当前功能的正常和异常场景。</td></tr>
<tr><td>集成测试</td><td>多个模块之间的调用和状态流转。</td></tr>
<tr><td>模拟硬件测试</td><td>使用 Mock 或模拟设备验证软件逻辑。</td></tr>
<tr><td>真实硬件测试</td><td>实际板卡、真实接口和实际设备验证。</td></tr>
<tr><td>产线测试</td><td>连续运行、批量任务和异常恢复验证。</td></tr>
</table>
<p>任何报告不得将这些类别混为一谈。</p>
</section>

<section>
<h2>十四、每个任务的实施和交付报告规范</h2>
<p>每完成一个任务，必须提交一份结构统一的实施报告。</p>

<h3>14.1 基本信息</h3>
<ul>
<li>任务编号和任务名称。</li>
<li>开始时间、结束时间。</li>
<li>当前分支、HEAD、版本号。</li>
<li>执行前工作区状态。</li>
</ul>

<h3>14.2 实际修改内容</h3>
<ul>
<li>修改文件完整列表。</li>
<li>每个文件具体修改内容。</li>
<li>关键函数或接口变化。</li>
<li>新增文件和测试文件。</li>
<li>与计划不同的地方及原因。</li>
</ul>

<h3>14.3 测试结果</h3>
<ul>
<li>执行的测试命令。</li>
<li>测试套件真实数量。</li>
<li>测试用例数量。</li>
<li>通过数量、失败数量和跳过数量。</li>
<li>失败用例和修复情况。</li>
<li>真实硬件是否参与。</li>
</ul>

<h3>14.4 风险和遗留问题</h3>
<ul>
<li>尚未验证的接口和硬件行为。</li>
<li>未解决的问题。</li>
<li>当前功能限制。</li>
<li>是否存在影响下一阶段的阻断问题。</li>
</ul>

<h3>14.5 报告模板</h3>
<pre>
任务编号：
任务名称：
执行结论：PASS / PARTIAL / FAIL

一、执行环境
分支：
HEAD：
版本：
工作区状态：

二、修改文件
文件路径：
修改内容：
修改原因：

三、实现说明
核心逻辑：
状态流转：
异常处理：
资源清理：

四、测试结果
测试命令：
专项测试：
直接回归：
语法检查：
通过数量：
失败数量：
跳过数量：

五、硬件验证
Mock：
模拟设备：
真实硬件：
验证型号：
验证结果：

六、遗留问题
问题：
影响：
是否阻断后续开发：

七、下一项任务
任务编号：
目标：
完成条件：
</pre>
</section>

<section>
<h2>十五、最终功能验收清单</h2>

<h3>检测系统</h3>
<ul class="checklist">
<li>检测方案可以创建、查看和选择。</li>
<li>检测项目可以配置、排序和启停。</li>
<li>不同型号可以配置不同检测方案。</li>
<li>检测任务有统一的状态管理。</li>
<li>检测步骤能够按规则执行。</li>
<li>检测过程有实时状态和日志。</li>
<li>检测任务支持超时、取消和异常处理。</li>
<li>检测结果保存原始数据和判定依据。</li>
<li>未知能力不会被误报为通过。</li>
<li>人工复核能够记录操作员和时间。</li>
</ul>

<h3>烧录系统</h3>
<ul class="checklist">
<li>现有 IO/ST-LINK 烧录功能保留。</li>
<li>现有 Main/USB DFU 烧录功能保留。</li>
<li>现有 Main/CubeProgrammer 烧录功能保留。</li>
<li>现有 Main/串口 Bootloader 烧录功能保留。</li>
<li>IO/Main 软件互斥有效。</li>
<li>取消和资源释放状态准确。</li>
<li>烧录失败不会被误报成功。</li>
<li>真实硬件验证范围有明确记录。</li>
</ul>

<h3>生产流程</h3>
<ul class="checklist">
<li>能够完成单台设备检测。</li>
<li>能够完成必要人工复核。</li>
<li>能够按照流程进入烧录。</li>
<li>能够显示 IO、Main 和整板结果。</li>
<li>能够连续处理多台设备。</li>
<li>不同设备任务和结果相互隔离。</li>
<li>能够保存完整生产记录。</li>
<li>能够查询和导出生产报告。</li>
<li>异常设备能够追溯和重新处理。</li>
</ul>
</section>

<section>
<h2>十六、任务执行顺序与阶段控制</h2>
<p>以下为固定顺序。每个任务完成后继续下一任务，不在每个小任务后启动新一轮全项目审查。</p>

<table>
<tr><th>顺序</th><th>任务</th><th>主要交付</th></tr>
<tr><td>1</td><td>A-01 P2-06</td><td>DFU 定时器生命周期治理及专项测试。</td></tr>
<tr><td>2</td><td>A-02 烧录基线</td><td>统一烧录状态和测试统计记录。</td></tr>
<tr><td>3</td><td>B-01 检测模块定点盘点</td><td>真实代码入口、能力清单和缺口清单。</td></tr>
<tr><td>4</td><td>B-02 检测数据模型</td><td>统一方案、步骤、任务和结果模型。</td></tr>
<tr><td>5</td><td>B-03 任务生命周期</td><td>任务状态、取消、超时和资源管理。</td></tr>
<tr><td>6</td><td>B-04 结果与日志基础</td><td>结果结构和日志关联。</td></tr>
<tr><td>7</td><td>C-01 项目列表</td><td>检测项目列表和详情。</td></tr>
<tr><td>8</td><td>C-02 参数管理</td><td>参数配置和验证。</td></tr>
<tr><td>9</td><td>C-03 型号方案</td><td>不同型号检测方案管理。</td></tr>
<tr><td>10</td><td>C-04 方案版本</td><td>项目启停、顺序和版本管理。</td></tr>
<tr><td>11</td><td>D-01 执行器接口</td><td>统一单项检测执行器。</td></tr>
<tr><td>12</td><td>D-02 步骤调度</td><td>顺序执行、超时和取消。</td></tr>
<tr><td>13</td><td>D-03 进度日志</td><td>实时执行状态。</td></tr>
<tr><td>14</td><td>D-04 结果判定</td><td>统一判定和人工复核状态。</td></tr>
<tr><td>15</td><td>D-05 重试资源管理</td><td>重试、资源释放和异常恢复。</td></tr>
<tr><td>16</td><td>E-01 项目候选清单</td><td>依据实际能力确定首批检测项目。</td></tr>
<tr><td>17</td><td>E-02 首批检测项目</td><td>逐项完成真实可实现的检测功能。</td></tr>
<tr><td>18</td><td>E-03 项目专项测试</td><td>正常、异常、超时和取消测试。</td></tr>
<tr><td>19</td><td>F-01 单台检测工作台</td><td>完整的单台设备操作界面。</td></tr>
<tr><td>20</td><td>F-02 检测状态展示</td><td>实时进度和异常展示。</td></tr>
<tr><td>21</td><td>F-03 人工复核</td><td>可追溯复核记录。</td></tr>
<tr><td>22</td><td>F-04 检测烧录衔接</td><td>检测到烧录的完整操作流程。</td></tr>
<tr><td>23</td><td>F-05 整板结果 UI</td><td>IO、Main、检测和烧录结果汇总。</td></tr>
<tr><td>24</td><td>F-06 批量生产</td><td>多台设备任务队列和隔离。</td></tr>
<tr><td>25</td><td>G-01 记录归档</td><td>单台设备完整记录。</td></tr>
<tr><td>26</td><td>G-02 数据持久化</td><td>任务和结果可靠保存。</td></tr>
<tr><td>27</td><td>G-03 报告生成</td><td>生产报告和导出。</td></tr>
<tr><td>28</td><td>G-04 历史查询</td><td>生产记录查询。</td></tr>
<tr><td>29</td><td>G-05 失败重试记录</td><td>重新处理和历史关联。</td></tr>
<tr><td>30</td><td>H-01 至 H-06</td><td>全量测试、真实硬件验证和最终交付。</td></tr>
</table>

<div class="callout">
<strong>执行控制规则：</strong>该表是完整路线图，不代表允许并行开发。实际执行始终只有一个当前任务。完成当前任务后，直接进入下一项；如发现阻断问题，只处理该阻断问题，不借机扩大审查范围。
</div>
</section>

<section>
<h2>十七、完成标准与项目最终交付定义</h2>

<h3>17.1 软件功能完成</h3>
<p>所有规划内检测管理、执行、结果、人工复核、烧录衔接、批量流程和报告功能均已实现，且对应自动化测试通过。</p>

<h3>17.2 真实硬件验证完成</h3>
<p>所有标记为支持的首批检测项目，必须在实际适用的硬件上完成验证。没有实际验证的项目必须明确标记为未验证，不得宣传为已经通过产线验证。</p>

<h3>17.3 产线可用</h3>
<p>操作人员能够按照规定流程完成单台和连续多台设备检测与烧录；任务状态真实、记录完整、失败可追溯、异常可恢复。</p>

<h3>17.4 最终交付物</h3>
<ul>
<li>完整应用源代码。</li>
<li>检测项目和检测方案配置。</li>
<li>检测执行引擎。</li>
<li>产线检测工作台。</li>
<li>烧录流程整合和整板结果界面。</li>
<li>检测及烧录历史记录。</li>
<li>生产报告生成和导出功能。</li>
<li>自动化测试及测试报告。</li>
<li>真实硬件验证报告。</li>
<li>产线操作说明。</li>
</ul>
</section>

<section>
<h2>十八、开发过程中的停止条件</h2>
<p>遇到以下情况必须暂停当前具体操作并记录原因，不得用不可靠的结果继续推进：</p>
<ul>
<li>发现当前修改会覆盖或破坏用户已有工作区内容。</li>
<li>发现真实接口能力不足以支撑当前检测项目。</li>
<li>检测判定依据不明确，无法区分通过与失败。</li>
<li>取消操作后无法确认底层任务是否已经停止。</li>
<li>通信资源所有权不明确，存在误关闭其他任务资源的风险。</li>
<li>数据保存失败却无法保证结果完整性。</li>
<li>测试失败且无法判断是代码问题还是测试环境问题。</li>
</ul>
<p>停止时只报告具体阻断点、影响范围、需要解决的最小问题和恢复条件，不得将无关模块全部列为阻断项。</p>
</section>

<section>
<h2>十九、本轮开发的第一项执行指令</h2>
<p><span class="tag todo">当前唯一任务</span></p>
<h3>A-01：完成 P2-06 detectDfu 定时器生命周期治理</h3>
<p>当前不启动检测系统多个模块的并行开发，也不重新进行烧录系统全面审查。先完成这项最后的烧录小修复，然后整理基线，直接转入检测模块建设。</p>

<h4>本任务必须完成</h4>
<ol>
<li>定位 <code>detectDfu</code> 中 1800ms 定时器及相关调用路径。</li>
<li>确认正常结束、异常、取消和设备断开时的定时器行为。</li>
<li>完成必要的定时器句柄管理与迟到回调隔离。</li>
<li>增加针对性专项测试。</li>
<li>运行专项测试和直接相关回归。</li>
<li>输出完整实施报告。</li>
</ol>

<h4>本任务禁止事项</h4>
<ul>
<li>不顺手修改其他烧录问题。</li>
<li>不进行全项目代码审查。</li>
<li>不重构 DFU 模块。</li>
<li>不改变正常 DFU 通信协议和烧录流程。</li>
<li>不修改用户已有的无关工作区内容。</li>
</ul>

<h4>完成后自动进入的下一阶段</h4>
<p>A-02 烧录基线整理完成后，立即启动 B-01 检测模块定点盘点，然后按本文件顺序持续开发检测系统核心功能。</p>
</section>

<footer>
Pixhawk 产线检测与烧录系统 V2.0.2 · 后续完整开发实施总计划<br>
本文件作为后续开发的统一任务路线、实施规范和最终验收依据。
</footer>
</main>
</body>
</html>
