'use strict';

/**
 * 六面放置用的 3D 四旋翼示意图（纯 CSS 3D，无外部资源）。
 *
 * 坐标系约定：局部 X = 机身右侧，Y = 机尾方向，Z = 顶面朝上；
 * 机头在 -Y 方向。PX4 用 FRD：+X = 机头，+Y = 右侧，+Z = 底面朝下。
 * 因此 PX4 的 +Z 面朝下 = 正常平放（不旋转），-Z 面朝下 = 倒扣。
 * 每个面朝下对应的旋转：
 *   +X（机头朝下） rotateX(90deg)
 *   -X（机头朝上） rotateX(-90deg)
 *   +Y（右侧朝下） rotateY(90deg)
 *   -Y（左侧朝下） rotateY(-90deg)
 *   +Z（底面朝下，正常平放） 不旋转
 *   -Z（顶面朝下，倒扣） rotateX(180deg)
 */

export const FACE_ROTATION = {
  0: 'rotateX(90deg)',
  1: 'rotateX(-90deg)',
  2: 'rotateY(90deg)',
  3: 'rotateY(-90deg)',
  4: '',
  5: 'rotateX(180deg)',
};

export const TILE_LABEL = {
  4: '水平',
  5: '倒扣',
  0: '机头朝下',
  1: '机头朝上',
  2: '右侧朝下',
  3: '左侧朝下',
};

function motorHTML(x, y, bladeA, bladeB) {
  return `<div class="q3-motor" style="--mx:${x}px;--my:${y}px">
    <i class="q3-motor-base"></i>
    <i class="q3-motor-cap"></i>
    <i class="q3-motor-top"></i>
    <i class="q3-propdisc"></i>
    <i class="q3-blade" style="--r:${bladeA}deg"></i>
    <i class="q3-blade" style="--r:${bladeB}deg"></i>
  </div>`;
}

function dronePartsHTML() {
  return `<div class="q3-drone">
    <div class="q3-body">
      <i class="q3-bf q3-side q3-front"></i>
      <i class="q3-bf q3-side q3-back"></i>
      <i class="q3-bf q3-side q3-left"></i>
      <i class="q3-bf q3-side q3-right"></i>
      <i class="q3-bf q3-bottom"></i>
      <i class="q3-bf q3-top"></i>
      <i class="q3-bf q3-canopy"></i>
    </div>
    <div class="q3-arms">
      <i class="q3-arm" style="--a:-45deg"></i>
      <i class="q3-arm" style="--a:45deg"></i>
      <i class="q3-arm" style="--a:135deg"></i>
      <i class="q3-arm" style="--a:-135deg"></i>
    </div>
    ${motorHTML(62, 62, 18, 108)}
    ${motorHTML(-62, 62, 64, 154)}
    ${motorHTML(62, -62, -28, 62)}
    ${motorHTML(-62, -62, 8, 98)}
    <div class="q3-gps"><i></i></div>
    <div class="q3-cam"><i class="q3-lens"></i></div>
  </div>`;
}

/** 单个 3D 场景：暗色台面 + 四旋翼，按 faceId 摆成对应朝向。 */
export function droneSceneHTML(faceId, { big = false } = {}) {
  const rot = FACE_ROTATION[faceId] || '';
  return `<div class="q3-scene${big ? ' q3-scene-big' : ''}">
    <div class="q3-view">
      <div class="q3-plate">
        <i class="q3-plate-grid"></i>
        <i class="q3-plate-shadow"></i>
      </div>
      <div class="q3-orient" style="transform: translateZ(34px) ${rot}">
        ${dronePartsHTML()}
      </div>
    </div>
  </div>`;
}
