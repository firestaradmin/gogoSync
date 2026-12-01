/**
 * controls.js - 控件展示页
 * 组合展示各类通用控件示例，控件实现见 js/components/ + css/components/。
 */

import { renderPanel } from "../components/panel.js";
import { UiToast } from "my-tauri-ui-kit";

/**
 * 渲染消息提示框分组
 */
function renderToasts() {
  return renderPanel({
    variant: "glass",
    title: "消息提示框 Toast",
    content: `
      <div class="ctl-row ctl-row--stack">
        <div style="font-size: var(--font-size-sm); color: var(--text-secondary); margin-bottom: 4px;">
          四种语义预设快捷调用：
        </div>
        <div class="ctl-row">
          <ui-button id="btn-toast-info" variant="secondary"><i class="ri-information-line"></i> Info 消息</ui-button>
          <ui-button id="btn-toast-success" variant="primary"><i class="ri-checkbox-circle-line"></i> Success 成功</ui-button>
          <ui-button id="btn-toast-warning" variant="secondary"><i class="ri-alert-line"></i> Warning 警告</ui-button>
          <ui-button id="btn-toast-error" variant="danger"><i class="ri-close-circle-line"></i> Error 错误</ui-button>
        </div>

        <div style="font-size: var(--font-size-sm); color: var(--text-secondary); margin-top: 10px; margin-bottom: 4px;">
          动画效果切换 (Slide / Scale / Fade)：
        </div>
        <div class="ctl-row">
          <ui-button id="btn-toast-anim-slide" variant="ghost">滑动淡入淡出 (Slide)</ui-button>
          <ui-button id="btn-toast-anim-scale" variant="ghost">弹性缩放 (Scale)</ui-button>
          <ui-button id="btn-toast-anim-fade" variant="ghost">纯透明度 (Fade)</ui-button>
        </div>

        <div style="font-size: var(--font-size-sm); color: var(--text-secondary); margin-top: 10px; margin-bottom: 4px;">
          9 大弹出锚点测试：
        </div>
        <div class="ctl-row" style="flex-wrap: wrap; gap: 6px;">
          <ui-button class="btn-toast-pos" data-pos="top-left" size="sm">Top Left</ui-button>
          <ui-button class="btn-toast-pos" data-pos="top-center" size="sm">Top Center</ui-button>
          <ui-button class="btn-toast-pos" data-pos="top-right" size="sm" variant="secondary">Top Right (默认)</ui-button>
          <ui-button class="btn-toast-pos" data-pos="center-left" size="sm">Center Left</ui-button>
          <ui-button class="btn-toast-pos" data-pos="center" size="sm">Center</ui-button>
          <ui-button class="btn-toast-pos" data-pos="center-right" size="sm">Center Right</ui-button>
          <ui-button class="btn-toast-pos" data-pos="bottom-left" size="sm">Bottom Left</ui-button>
          <ui-button class="btn-toast-pos" data-pos="bottom-center" size="sm">Bottom Center</ui-button>
          <ui-button class="btn-toast-pos" data-pos="bottom-right" size="sm">Bottom Right</ui-button>
        </div>

        <div style="font-size: var(--font-size-sm); color: var(--text-secondary); margin-top: 10px; margin-bottom: 4px;">
          内置 3 种轻盈合成音效测试 (Web Audio 实时合成)：
        </div>
        <div class="ctl-row">
          <ui-button id="btn-toast-sound-notice" variant="secondary"><i class="ri-volume-up-line"></i> Notice 清脆叮咚</ui-button>
          <ui-button id="btn-toast-sound-success" variant="secondary"><i class="ri-volume-up-line"></i> Success 愉悦三和弦</ui-button>
          <ui-button id="btn-toast-sound-alert" variant="secondary"><i class="ri-volume-up-line"></i> Alert 警示双击</ui-button>
        </div>

        <div style="font-size: var(--font-size-sm); color: var(--text-secondary); margin-top: 10px; margin-bottom: 4px;">
          高级功能 (常驻手动关 / 自定义DOM与操作按钮 / 动态更新)：
        </div>
        <div class="ctl-row">
          <ui-button id="btn-toast-persistent" variant="secondary">常驻手动关闭</ui-button>
          <ui-button id="btn-toast-custom-dom" variant="primary">自定义DOM动作卡片</ui-button>
          <ui-button id="btn-toast-update" variant="secondary">倒计时进度更新</ui-button>
          <ui-button id="btn-toast-clear" variant="ghost">清空所有</ui-button>
        </div>
      </div>
    `,
  });
}

/**
 * 渲染按钮分组
 */
function renderButtons() {
  return renderPanel({
    variant: "glass",
    title: "按钮 Button",
    content: `
      <div class="ctl-row">
        <ui-button variant="primary">主按钮</ui-button>
        <ui-button variant="secondary">次按钮</ui-button>
        <ui-button variant="ghost">幽灵按钮</ui-button>
        <ui-button variant="danger">危险按钮</ui-button>
        <ui-button disabled>禁用按钮</ui-button>
      </div>
      <div class="ctl-row">
        <ui-button variant="primary"><span class="ri-download-2-line" slot="icon"></span>带图标</ui-button>
        <ui-button variant="primary" round><span class="ri-add-line" slot="icon"></span></ui-button>
        <ui-button variant="primary" loading><span class="ui-spin ri-loader-4-line" slot="icon"></span>加载中</ui-button>
        <ui-button variant="primary" size="lg">大按钮</ui-button>
        <ui-button variant="primary" size="sm">小按钮</ui-button>
      </div>
      <div class="ctl-row">
        <ui-icon-button title="图标按钮"><i class="ri-settings-3-line"></i></ui-icon-button>
        <ui-icon-button size="sm" title="小图标按钮"><i class="ri-home-4-line"></i></ui-icon-button>
        <ui-icon-button size="lg" title="大图标按钮"><i class="ri-exchange-2-line"></i></ui-icon-button>
        <ui-icon-button disabled title="禁用"><i class="ri-delete-bin-line"></i></ui-icon-button>
      </div>
    `,
  });
}

/**
 * 渲染输入框分组
 */
function renderInputs() {
  return renderPanel({
    variant: "glass",
    title: "输入框 Input",
    content: `
      <div class="ctl-row ctl-row--stack">
        <div class="ctl-field">
          <label class="ctl-label" for="ctl-input-text">文本</label>
          <ui-input id="ctl-input-text" type="text" placeholder="请输入内容" value="示例文本"></ui-input>
        </div>
        <div class="ctl-field">
          <label class="ctl-label" for="ctl-input-search">搜索</label>
          <ui-input id="ctl-input-search" type="search" placeholder="搜索…"></ui-input>
        </div>
        <div class="ctl-row">
          <div class="ctl-field">
            <label class="ctl-label" for="ctl-input-number">数字</label>
            <ui-stepper id="ctl-input-number" value="42" step="1" min="0"></ui-stepper>
          </div>
          <div class="ctl-field">
            <label class="ctl-label" for="ctl-input-password">密码</label>
            <ui-input id="ctl-input-password" type="password" placeholder="••••••"></ui-input>
          </div>
          <div class="ctl-field">
            <label class="ctl-label" for="ctl-input-disabled">禁用</label>
            <ui-input id="ctl-input-disabled" type="text" value="不可编辑" disabled></ui-input>
          </div>
        </div>
      </div>
    `,
  });
}

/**
 * 渲染浮动标签输入框分组（集成表单）
 */
function renderIntegrationFormInputs() {
  return renderPanel({
    variant: "glass",
    title: "集成表单输入框 Integration Form Input",
    content: `
      <div class="ctl-row">
        <ui-float-input id="ctl-int-email" type="email" label="Email"></ui-float-input>
        <ui-float-input id="ctl-int-name" type="text" label="姓名" value="示例姓名"></ui-float-input>
      </div>
    `,
  });
}

/**
 * 渲染滑块分组
 */
function renderSliders() {
  return renderPanel({
    variant: "glass",
    title: "滑块 Slider",
    content: `
      <div class="ctl-row ctl-row--stack">
        <ui-slider label="音量" min="0" max="100" value="50"></ui-slider>
        <ui-slider label="磨砂强度" min="0" max="60" value="8" suffix="px"></ui-slider>
      </div>
    `,
  });
}

/**
 * 渲染复选框分组
 */
function renderCheckboxes() {
  return renderPanel({
    variant: "glass",
    title: "复选框 Checkbox",
    content: `
      <div class="ctl-row">
        <ui-checkbox checked label="已选中"></ui-checkbox>
        <ui-checkbox label="未选中"></ui-checkbox>
        <ui-checkbox disabled label="禁用"></ui-checkbox>
      </div>
    `,
  });
}

/**
 * 渲染单选框分组
 */
function renderRadios() {
  return renderPanel({
    variant: "glass",
    title: "单选框 Radio",
    content: `
      <div class="ctl-row">
        <ui-radio name="ctl-radio" value="a" checked label="选项 A"></ui-radio>
        <ui-radio name="ctl-radio" value="b" label="选项 B"></ui-radio>
        <ui-radio name="ctl-radio" value="c" disabled label="禁用"></ui-radio>
      </div>
    `,
  });
}

/**
 * 渲染开关分组
 */
function renderSwitches() {
  return renderPanel({
    variant: "glass",
    title: "开关 Switch",
    content: `
      <div class="ctl-row">
        <ui-switch checked label="已开启"></ui-switch>
        <ui-switch label="已关闭"></ui-switch>
        <ui-switch disabled label="禁用"></ui-switch>
      </div>
    `,
  });
}

/**
 * 渲染下拉选择分组
 */
function renderSelects() {
  return renderPanel({
    variant: "glass",
    title: "下拉选择 Select",
    content: `
      <div class="ctl-row">
        <div class="ctl-field">
          <label class="ctl-label" for="ctl-select">请选择</label>
          <ui-select id="ctl-select">
            <option value="1">选项一</option>
            <option value="2" selected>选项二</option>
            <option value="3">选项三</option>
          </ui-select>
        </div>
      </div>
    `,
  });
}

/**
 * 渲染文本域分组
 */
function renderTextareas() {
  return renderPanel({
    variant: "glass",
    title: "文本域 Textarea",
    content: `
      <div class="ctl-row ctl-row--stack">
        <div class="ctl-field">
          <label class="ctl-label" for="ctl-textarea">备注</label>
          <ui-textarea id="ctl-textarea" rows="4" placeholder="请输入多行文本…"></ui-textarea>
        </div>
      </div>
    `,
  });
}

/**
 * 渲染颜色选择器分组
 */
function renderColorPicker() {
  return renderPanel({
    variant: "glass",
    title: "颜色选择器 Color Picker",
    content: `
      <div class="ctl-row">
        <ui-color-picker value="#B9ABD4"></ui-color-picker>
      </div>
    `,
  });
}

/**
 * 渲染色卡分组
 */
function renderColorSwatches() {
  return renderPanel({
    variant: "glass",
    title: "色卡 Color Swatch",
    content: `
      <div class="ctl-row">
        <ui-color-swatch value="blue" color="#3b82f6" selected title="蓝色"></ui-color-swatch>
        <ui-color-swatch value="purple" color="#8b5cf6" title="紫色"></ui-color-swatch>
        <ui-color-swatch value="green" color="#22c55e" title="绿色"></ui-color-swatch>
        <ui-color-swatch variant="theme" value="theme" title="跟随主题"></ui-color-swatch>
        <ui-color-swatch value="custom" title="自定义"></ui-color-swatch>
      </div>
    `,
  });
}

/**
 * 渲染表单关联分组：真实 <form> 提交，演示 light DOM 表单控件的
 * FormData / form.elements 原生关联（无需 ElementInternals）。
 */
function renderForm() {
  return renderPanel({
    variant: "glass",
    title: "表单关联 Form（light DOM 原生参与提交）",
    content: `
      <form id="ctl-form" class="ctl-row ctl-row--stack">
        <div class="ctl-field">
          <label class="ctl-label">用户名</label>
          <ui-input name="username" type="text" placeholder="请输入用户名" value="admin"></ui-input>
        </div>
        <div class="ctl-field">
          <label class="ctl-label">邮箱</label>
          <ui-input name="email" type="email" placeholder="you@example.com"></ui-input>
        </div>
        <div class="ctl-field">
          <label class="ctl-label">界面方案（自定义 select，不参与 FormData）</label>
          <ui-select id="ctl-form-theme" name="theme">
            <option value="auto">跟随系统</option>
            <option value="dark" selected>深色</option>
            <option value="light">浅色</option>
          </ui-select>
        </div>
        <div class="ctl-row">
          <div class="ctl-field">
            <label class="ctl-label">昵称</label>
            <ui-float-input name="nickname" type="text" label="昵称"></ui-float-input>
          </div>
          <div class="ctl-field">
            <label class="ctl-label">人数</label>
            <ui-stepper name="guests" value="2" min="0" max="10" step="1"></ui-stepper>
          </div>
          <div class="ctl-field ctl-field--grow">
            <label class="ctl-label">音量</label>
            <ui-slider name="volume" min="0" max="100" value="50" show-value></ui-slider>
          </div>
        </div>
        <div class="ctl-row">
          <ui-checkbox name="subscribe" checked label="订阅更新"></ui-checkbox>
          <ui-switch name="vip" label="VIP 会员"></ui-switch>
        </div>
        <ui-radio name="plan" value="free" checked label="免费版"></ui-radio>
        <ui-radio name="plan" value="pro" label="专业版"></ui-radio>
        <ui-button type="submit" variant="primary">提交（查看 FormData）</ui-button>
      </form>
      <pre id="ctl-form-output" class="ctl-output"></pre>
    `,
  });
}

/**
 * 渲染标签页分组（演示 <ui-tabs>：下划线指示条 + 图标 + 禁用项）
 */
function renderTabs() {
  return renderPanel({
    variant: "glass",
    title: "标签页 Tabs",
    content: `
      <div class="ctl-tabs">
        <ui-tabs id="ctl-tabs"></ui-tabs>
        <div class="ctl-tab-panel" data-panel="a" role="tabpanel">标签 A 的面板内容</div>
        <div class="ctl-tab-panel" data-panel="b" role="tabpanel" hidden>标签 B 的面板内容</div>
        <div class="ctl-tab-panel" data-panel="c" role="tabpanel" hidden>标签 C 的面板内容（禁用，无法切换）</div>
      </div>
    `,
  });
}

export function render() {
  return `
    <div class="ctl-page">
      ${renderToasts()}
      ${renderButtons()}
      ${renderInputs()}
      ${renderIntegrationFormInputs()}
      ${renderForm()}
      ${renderTabs()}
      ${renderSelects()}
      ${renderTextareas()}
      ${renderSliders()}
      ${renderColorPicker()}
      ${renderColorSwatches()}
      <div class="ctl-row">
        ${renderCheckboxes()}
        ${renderRadios()}
      </div>
      ${renderSwitches()}
    </div>
  `;
}

/**
 * 绑定交互：初始化各通用控件
 */
export function bindEvents() {
  const form = document.getElementById("ctl-form");
  const output = document.getElementById("ctl-form-output");
  const onSubmit = (e) => {
    e.preventDefault();
    // light DOM 下内部原生控件直接参与 FormData（radio/checkbox 按 name 分组；
    // 提交按钮 ui-button 的内部 <button type="submit"> 也直接触发本 submit 事件）
    const data = {};
    new FormData(form).forEach((value, key) => {
      if (data[key]) data[key] = Array.isArray(data[key]) ? [...data[key], value] : [data[key], value];
      else data[key] = value;
    });
    data.theme = document.getElementById("ctl-form-theme")?.value ?? "";
    output.textContent = JSON.stringify(data, null, 2);
  };
  form.addEventListener("submit", onSubmit);

  // 标签页展示：items 驱动标签条，select 切换面板
  const tabs = document.getElementById("ctl-tabs");
  const onTabsSelect = (e) => {
    const value = e.detail?.value;
    document.querySelectorAll(".ctl-tab-panel").forEach((panel) => {
      panel.hidden = panel.dataset.panel !== value;
    });
  };
  if (tabs) {
    tabs.items = [
      { value: "a", label: "普通", icon: "ri-home-4-line" },
      { value: "b", label: "带图标", icon: "ri-tools-line" },
      { value: "c", label: "禁用", icon: "ri-lock-line", disabled: true },
    ];
    tabs.value = "a";
    tabs.addEventListener("select", onTabsSelect);
  }

  // Toast 示例交互事件绑定
  const btnInfo = document.getElementById("btn-toast-info");
  const onInfo = () => UiToast.info("这是一条普通通知消息，用于常规系统通知。");
  btnInfo?.addEventListener("click", onInfo);

  const btnSuccess = document.getElementById("btn-toast-success");
  const onSuccess = () => UiToast.success("保存成功！所有配置已即时同步至云端。");
  btnSuccess?.addEventListener("click", onSuccess);

  const btnWarning = document.getElementById("btn-toast-warning");
  const onWarning = () => UiToast.warning("网络连接不太稳定，正在尝试自动重连…");
  btnWarning?.addEventListener("click", onWarning);

  const btnError = document.getElementById("btn-toast-error");
  const onError = () => UiToast.error("操作失败！请检查系统权限或联系管理员。");
  btnError?.addEventListener("click", onError);

  // 动画类型
  const btnSlide = document.getElementById("btn-toast-anim-slide");
  const onSlide = () => UiToast.show({
    title: "滑动动画 (Slide)",
    content: "从边缘平滑滑入并带透明度淡入，离场时反向滑出。",
    animation: "slide",
    type: "info",
  });
  btnSlide?.addEventListener("click", onSlide);

  const btnScale = document.getElementById("btn-toast-anim-scale");
  const onScale = () => UiToast.show({
    title: "缩放弹性动画 (Scale)",
    content: "带有轻微弹性质感的缩放弹出，非常适合中心或重要提醒。",
    animation: "scale",
    type: "success",
  });
  btnScale?.addEventListener("click", onScale);

  const btnFade = document.getElementById("btn-toast-anim-fade");
  const onFade = () => UiToast.show({
    title: "透明度动画 (Fade)",
    content: "原地纯粹的 Opacity 淡入淡出，视觉干扰最小。",
    animation: "fade",
    type: "warning",
  });
  btnFade?.addEventListener("click", onFade);

  // 9 点位置
  const posButtons = document.querySelectorAll(".btn-toast-pos");
  const onPosClick = (e) => {
    const pos = e.currentTarget.dataset.pos;
    UiToast.show({
      position: pos,
      title: `锚点: ${pos}`,
      content: `当前提示正在位于 [${pos}] 排队堆叠显示。`,
      type: "info",
    });
  };
  posButtons.forEach((btn) => btn.addEventListener("click", onPosClick));

  // 音效测试
  const btnSoundNotice = document.getElementById("btn-toast-sound-notice");
  const onSoundNotice = () => UiToast.show({
    title: "新消息通知",
    content: "伴随 [notice] 清脆叮咚音效弹出",
    type: "info",
    sound: "notice",
  });
  btnSoundNotice?.addEventListener("click", onSoundNotice);

  const btnSoundSuccess = document.getElementById("btn-toast-sound-success");
  const onSoundSuccess = () => UiToast.show({
    title: "任务完成！",
    content: "伴随 [success] 愉悦三和弦音效弹出",
    type: "success",
    sound: "success",
  });
  btnSoundSuccess?.addEventListener("click", onSoundSuccess);

  const btnSoundAlert = document.getElementById("btn-toast-sound-alert");
  const onSoundAlert = () => UiToast.show({
    title: "安全警告！",
    content: "伴随 [alert] 警示双击哔哔音效弹出",
    type: "error",
    sound: "alert",
  });
  btnSoundAlert?.addEventListener("click", onSoundAlert);

  // 常驻带关闭按钮
  const btnPersistent = document.getElementById("btn-toast-persistent");
  const onPersistent = () => UiToast.show({
    title: "常驻卡片 (duration=0)",
    content: "这条消息不会自动关闭，需要用户手动点击右上角关闭按钮或通过代码句柄关闭。",
    duration: 0,
    closable: true,
    type: "warning",
  });
  btnPersistent?.addEventListener("click", onPersistent);

  // 自定义 DOM 节点
  const btnCustomDom = document.getElementById("btn-toast-custom-dom");
  const onCustomDom = () => {
    const wrap = document.createElement("div");
    wrap.innerHTML = `
      <div style="margin-bottom: 6px;">发现了新版本 v2.0.4，是否立即更新？</div>
      <div style="display: flex; gap: 8px;">
        <button id="toast-action-update" style="padding: 3px 10px; border-radius: 4px; background: var(--accent-base); color: #fff; border: none; cursor: pointer; font-size: 12px;">立即更新</button>
        <button id="toast-action-ignore" style="padding: 3px 10px; border-radius: 4px; background: transparent; color: var(--text-secondary); border: 1px solid var(--border-color); cursor: pointer; font-size: 12px;">稍后再说</button>
      </div>
    `;
    const handle = UiToast.show({
      title: "系统升级提示",
      content: wrap,
      duration: 6000,
      closable: true,
      icon: "ri-download-cloud-2-line",
    });

    wrap.querySelector("#toast-action-update")?.addEventListener("click", () => {
      handle.close();
      UiToast.success("已开始后台静默下载升级包…");
    });
    wrap.querySelector("#toast-action-ignore")?.addEventListener("click", () => {
      handle.close();
    });
  };
  btnCustomDom?.addEventListener("click", onCustomDom);

  // 动态更新 Toast 内容
  const btnUpdate = document.getElementById("btn-toast-update");
  const onUpdate = () => {
    let count = 3;
    const handle = UiToast.show({
      title: "正在上传文件...",
      content: `剩余 ${count} 秒完成`,
      duration: 4000,
      icon: "ri-loader-4-line",
    });
    const interval = setInterval(() => {
      count--;
      if (count > 0) {
        handle.update({ content: `剩余 ${count} 秒完成` });
      } else {
        clearInterval(interval);
        handle.update({
          title: "上传完成！",
          content: "文件已成功处理",
          type: "success",
          icon: "ri-checkbox-circle-line",
        });
      }
    }, 1000);
  };
  btnUpdate?.addEventListener("click", onUpdate);

  // 清空所有
  const btnClear = document.getElementById("btn-toast-clear");
  const onClear = () => UiToast.clear();
  btnClear?.addEventListener("click", onClear);

  return () => {
    form.removeEventListener("submit", onSubmit);
    tabs?.removeEventListener("select", onTabsSelect);
    btnInfo?.removeEventListener("click", onInfo);
    btnSuccess?.removeEventListener("click", onSuccess);
    btnWarning?.removeEventListener("click", onWarning);
    btnError?.removeEventListener("click", onError);
    btnSlide?.removeEventListener("click", onSlide);
    btnScale?.removeEventListener("click", onScale);
    btnFade?.removeEventListener("click", onFade);
    btnSoundNotice?.removeEventListener("click", onSoundNotice);
    btnSoundSuccess?.removeEventListener("click", onSoundSuccess);
    btnSoundAlert?.removeEventListener("click", onSoundAlert);
    posButtons.forEach((btn) => btn.removeEventListener("click", onPosClick));
    btnPersistent?.removeEventListener("click", onPersistent);
    btnCustomDom?.removeEventListener("click", onCustomDom);
    btnUpdate?.removeEventListener("click", onUpdate);
    btnClear?.removeEventListener("click", onClear);
  };
}
