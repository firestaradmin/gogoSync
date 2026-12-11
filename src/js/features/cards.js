/**
 * cards.js - 卡片容器视图
 * 展示子仓库中的面板与卡片容器组件（懒加载，仅调试版可见）
 */
import "my-tauri-ui-kit/showcase";
import "../../css/features/cards.css";
import pic1 from "../../assets/pics/1.webp";
import pic3 from "../../assets/pics/3.webp";
import pic4 from "../../assets/pics/4.webp";
import pic5 from "../../assets/pics/5.webp";
import pokemonCard1 from "../../assets/pics/pokemoncard1.png";
import pokemonCard2 from "../../assets/pics/pokemoncard2.jpg";
import pokemonCard3 from "../../assets/pics/pokemoncard3.jpg";

/**
 * 渲染基础玻璃面板示例
 */
function renderPanelSection() {
  return `
    <div class="cards-section">
      <div class="cards-section__header">
        <span class="cards-section__divider"></span>
        <h3 class="cards-section__title">面板容器</h3>
        <span class="cards-section__divider"></span>
      </div>
      <div class="cards-grid">
        <ui-panel variant="glass" heading="玻璃面板 glass-panel" desc="基础磨砂玻璃面板，用于承载设置项、分组内容等。">
          <p class="cards-demo-text">这是基础面板的正文内容区域，可放置任意控件与说明文字。</p>
        </ui-panel>
        <ui-panel variant="feature" heading="特色面板 anim-feature-dynamic-highlight" desc="带高光描边效果的面板，适合强调/主要内容的容器。">
          <p class="cards-demo-text">特色面板在基础面板之上叠加了一层高光渐变描边，视觉更突出。</p>
        </ui-panel>
      </div>
    </div>
  `;
}

/**
 * 渲染动态玻璃卡片示例
 */
function renderDynamicCardSection() {
  return `
    <div class="cards-section">
      <div class="cards-section__header">
        <span class="cards-section__divider"></span>
        <h3 class="cards-section__title">动态玻璃卡片</h3>
        <span class="cards-section__divider"></span>
      </div>
      <div class="cards-grid cards-grid--3">
        <ui-glass-card heading="动态玻璃卡片" desc="液态磨砂质感，悬浮时触发流光动画。">
          <span slot="icon" class="ri-window-2-line"></span>
        </ui-glass-card>
        <ui-glass-card heading="卡片可复用" desc="支持图标、标题、描述与附加类名，任意位置复用。">
          <span slot="icon" class="ri-image-line"></span>
        </ui-glass-card>
        <ui-glass-card heading="灵活配置" desc="通过参数控制内容展示，保持统一的玻璃视觉语言。">
          <span slot="icon" class="ri-settings-3-line"></span>
        </ui-glass-card>
      </div>
    </div>
  `;
}

/**
 * 渲染游戏卡片示例
 */
function renderSteamGameCardSection() {
  return `
    <div class="cards-section">
      <div class="cards-section__header">
        <span class="cards-section__divider"></span>
        <h3 class="cards-section__title">游戏卡片 steam-game-card</h3>
        <span class="cards-section__divider"></span>
      </div>
      <div class="cards-flex cards-flex--sm">
        <ui-steam-card heading="可选标题" desc="可选描述" image="${pic1}" badge="可选标签"></ui-steam-card>
        <ui-steam-card image="${pic3}" badge="IMAGE"></ui-steam-card>
        <ui-steam-card image="${pic4}" badge="IMAGE"></ui-steam-card>
        <ui-steam-card image="${pic5}"></ui-steam-card>
      </div>
    </div>
  `;
}

/**
 * 渲染全息卡片示例
 */
function renderPokemonCardSection() {
  return `
    <div class="cards-section">
      <div class="cards-section__header">
        <span class="cards-section__divider"></span>
        <h3 class="cards-section__title">全息卡片 pokemon-card</h3>
        <span class="cards-section__divider"></span>
      </div>
      <div class="cards-flex">
        <ui-pokemon-card image="${pokemonCard1}"></ui-pokemon-card>
        <ui-pokemon-card image="${pokemonCard2}"></ui-pokemon-card>
        <ui-pokemon-card image="${pokemonCard3}"></ui-pokemon-card>
      </div>
    </div>
  `;
}

/**
 * 渲染卡片容器视图
 */
export function render() {
  return `
    <div class="settings-group">
      ${renderPanelSection()}
      ${renderDynamicCardSection()}
      ${renderSteamGameCardSection()}
      ${renderPokemonCardSection()}
    </div>
  `;
}

/**
 * 绑定交互事件（全息卡片交互已内聚在 <ui-pokemon-card> 组件内，无需额外绑定）
 */
export function bindEvents() {
  return () => {};
}
