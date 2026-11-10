'use strict';

// 首帧前恢复上次选择的日间/夜间模式，避免启动时闪白或闪黑。
(() => {
  let theme = 'dark';
  try {
    const saved = localStorage.getItem('pixhawk.theme');
    if (saved === 'light' || saved === 'dark') theme = saved;
  } catch (_) {}
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
})();
