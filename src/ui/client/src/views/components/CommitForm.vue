<!--
  ~ Copyright 2026 xz333221
  ~
  ~ Licensed under the Apache License, Version 2.0 (the "License");
  ~ you may not use this file except in compliance with the License.
  ~ You may obtain a copy of the License at
  ~
  ~     http://www.apache.org/licenses/LICENSE-2.0
  ~
  ~ Unless required by applicable law or agreed to in writing, software
  ~ distributed under the License is distributed on an "AS IS" BASIS,
  ~ WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
  ~ See the License for the specific language governing permissions and
  ~ limitations under the License.
  -->
<script setup lang="ts">
import { $t } from "@/lang/static";
import { ref, computed, watch, onMounted, nextTick } from "vue";
import { ElMessage } from "element-plus";
import { LoaderCircle as Loading, ArrowDown, Bot } from 'kubai-icons-vue/line'
import SuccessModal from "@/components/SuccessModal.vue";
import { useSuccessModal } from "@/composables/useSuccessModal";
import { useGitStore } from "@stores/gitStore";
import { useConfigStore } from "@stores/configStore";
import { useLocaleStore } from "@stores/localeStore";
import { isFilePathLocked } from "@/utils/fileLock";
import TemplateManager from "@components/TemplateManager.vue";
import GitCommandPreview from "@components/GitCommandPreview.vue";
import GitActionButtons from "@/components/GitActionButtons.vue";
import IconButton from "@components/IconButton.vue";
import { isQuickPushDisabled } from "@/components/buttons/QuickPushButton.vue";

// AI 生成提交信息
const aiGenerating = ref(false);
// AI 提交并推送的「AI 生成信息」阶段（之后的暂存/提交/推送由按钮自己的
// gitStore.isAddingFiles / isCommiting / isPushing 驱动 loading）
const aiQuickPushing = ref(false);
// AI 生成期间上下文（项目/分支/选择模式/所选文件）发生变化时置位：
// 不自动提交，保留生成内容并提示用户核对/重新生成
const aiStaleContext = ref(false);

interface AiContextSnapshot {
  directory: string
  branch: string
  isSelectionMode: boolean
  selectedFiles: string[]
}

function captureAiContextSnapshot(): AiContextSnapshot {
  return {
    directory: [configStore.currentDirectory || '', (gitStore as any).currentProjectPath || ''].join('|'),
    branch: gitStore.currentBranch || '',
    isSelectionMode: !!gitStore.isSelectionMode,
    selectedFiles: [...(gitStore.selectedFiles ?? [])].map(p => String(p)).sort(),
  }
}

function isAiContextChanged(snapshot: AiContextSnapshot): boolean {
  const current = captureAiContextSnapshot()
  if (current.directory !== snapshot.directory) return true
  if (current.branch !== snapshot.branch) return true
  if (current.isSelectionMode !== snapshot.isSelectionMode) return true
  if (current.selectedFiles.length !== snapshot.selectedFiles.length) return true
  for (let i = 0; i < current.selectedFiles.length; i++) {
    if (current.selectedFiles[i] !== snapshot.selectedFiles[i]) return true
  }
  return false
}

/**
 * 请求 AI 生成提交信息并写入表单字段（标准化模式写 类型/范围/描述，
 * 普通模式写整条 message）。返回是否成功——失败时已经弹过 ElMessage。
 */
async function requestAiCommitMessage(): Promise<boolean> {
  // 选择模式下：仅按所选文件生成,把路径下发后端,后端在 git 层面裁剪 diff
  const isSelectedMode = gitStore.isSelectionMode && gitStore.selectedFiles.size > 0;
  const selectedPaths = isSelectedMode ? [...gitStore.selectedFiles] : [];

  const localeStore = useLocaleStore();
  const res = await fetch('/api/config/generate-commit-message', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ selectedPaths, locale: localeStore.currentLocale })
  });
  const data = await res.json();
  if (!data.success) {
    // 后端按 code 返回结构化错误: TIMEOUT / GENERATE_FAILED / NO_MODEL / NO_JSON / PARSE_FAILED / HTTP_ERR
    // 前端按 code 走 i18n,error 字段仅在无法识别时兜底展示(比如 HTTP 502 等)
    const code = (data as { code?: string }).code;
    const fallback = data.error || $t('@76872:AI生成失败');
    const i18nByCode: Record<string, string> = {
      TIMEOUT: '@76872:AI生成超时，请重试或检查模型响应速度',
      NO_MODEL: '@76872:未配置AI模型，请先在通用设置中添加模型',
      NO_JSON: '@76872:AI未返回有效结果，请重试',
      PARSE_FAILED: '@76872:AI返回格式无法解析，请重试',
      GENERATE_FAILED: '@76872:AI生成失败',
      HTTP_ERR: '@76872:AI生成失败'
    };
    const key = code ? i18nByCode[code] : null;
    ElMessage.error(key ? $t(key) : fallback);
    return false;
  }

  const validTypes = ['feat', 'fix', 'docs', 'style', 'refactor', 'test', 'chore'];
  if (isStandardCommit.value) {
    if (data.type && validTypes.includes(data.type)) {
      commitType.value = data.type;
    }
    if (data.scope !== undefined) {
      commitScope.value = data.scope;
    }
    if (data.description) {
      commitDescription.value = data.description;
    }
  } else {
    const msg = data.type && data.description
      ? (data.scope ? `${data.type}(${data.scope}): ${data.description}` : `${data.type}: ${data.description}`)
      : (data.description || '');
    if (msg) commitMessage.value = msg;
  }
  return true;
}

async function handleAiGenerateCommit() {
  if (aiGenerating.value) return;
  aiGenerating.value = true;
  try {
    const ok = await requestAiCommitMessage();
    if (!ok) return;
    ElMessage.success($t('@76872:AI已生成提交信息'));
  } catch (error) {
    ElMessage.error(`${$t('@76872:AI生成失败')}: ${(error as Error).message}`);
  } finally {
    aiGenerating.value = false;
  }
}

/**
 * AI 提交并推送：AI 现场写提交信息 → 填进表单 → 复用「一键推送」那条链路
 * （暂存 → 提交 → 推送全员走 QuickPushButton，不另起一套）。
 * 本地已提交、只差推送时跳过 AI，直接推。
 */
async function handleAiQuickPush() {
  if (aiQuickPushing.value) return;
  aiQuickPushing.value = true;
  aiStaleContext.value = false;
  try {
    const isSelectedMode = gitStore.isSelectionMode && gitStore.selectedFiles.size > 0;
    const hasChanges = gitStore.fileList.some(
      (file) => !isFilePathLocked(file.path, configStore.lockedFiles)
    );

    if (isSelectedMode || hasChanges) {
      // 发起前记录上下文快照：生成期间改选/退出选择/切项目/切分支都不能静默提交
      const snapshot = captureAiContextSnapshot()
      // 2026-10-10：这一段原先盖了一层全屏 GlobalLoading，只为等一个网络请求
      // 就把整个界面糊住（用户："这个不要搞成全屏的，就在按钮上 loading 就行"）。
      // 现在生成期间的反馈全部由按钮自己承担 —— AiQuickPushButton 的
      // :generating（= aiQuickPushing）驱动它自己的 loading 转圈 + 文案，
      // 这里不再碰全局遮罩；随后的暂存/提交/推送照旧走 gitStore 那套状态。
      const ok = await requestAiCommitMessage();
      if (!ok) return;

      // 上下文已变化：不自动提交，生成内容留在提交框里让用户核对
      if (isAiContextChanged(snapshot)) {
        aiStaleContext.value = true
        return
      }

      // finalCommitMessage / hasUserCommitMessage 是 computed，要等这一帧的
      // props 传导下去，QuickPushButton 才拿得到新的提交信息
      await nextTick();
      if (!hasUserCommitMessage.value) {
        // AI 回了条空描述——没有提交信息就提交，git 会直接失败
        ElMessage.error($t('@76872:AI生成失败'));
        return;
      }
    }

    // 复用「一键推送」那条链路；组件被 stub / 未挂载时静默跳过，
    // 不要因为拿不到 ref 就误报成「AI 生成失败」
    await gitActionButtonsRef.value?.triggerQuickPush?.();
  } catch (error) {
    console.error("AI 提交并推送失败:", error);
    ElMessage.error(`${$t('@76872:AI生成失败')}: ${(error as Error).message}`);
  } finally {
    aiQuickPushing.value = false;
  }
}

const gitStore = useGitStore();
const configStore = useConfigStore();
const commitMessage = ref("");
const { successState } = useSuccessModal();
const isUpdatingStatus = ref(false); // 添加状态更新中的标识
// 添加默认提交信息变量
const defaultCommitMessage = ref("");
const isStandardCommit = computed({
  get: () => configStore.isStandardCommit,
  set: (v) => { configStore.isStandardCommit = v }
})
const commitType = ref("feat");
const commitScope = ref("");
const commitDescription = ref("");
const commitBody = ref("");
const commitFooter = ref("");
// 提交模板相关变量
const descriptionTemplates = ref<string[]>([]);
// 添加对话框可见性变量
const descriptionDialogVisible = ref(false);

// 作用域模板相关变量
const scopeTemplates = ref<string[]>([]);
const scopeDialogVisible = ref(false);

// 默认提交信息设置相关变量
const defaultMessageDialogVisible = ref(false);

// 跳过钩子
const skipHooks = computed({
  get: () => configStore.skipHooks,
  set: (v) => { configStore.skipHooks = v }
})

// 回车自动一键提交开关
const autoQuickPushOnEnter = computed({
  get: () => configStore.autoQuickPushOnEnter,
  set: (v) => { configStore.autoQuickPushOnEnter = v }
})

const gitActionButtonsRef = ref<InstanceType<typeof GitActionButtons> | null>(
  null
);

// 添加控制正文和页脚显示的状态变量
const showAdvancedFields = ref(false);

// 提交类型选项（支持国际化）
const commitTypeOptions = computed(() => [
  { value: "feat", label: `feat: ${$t("@76872:新功能")}` },
  { value: "fix", label: `fix: ${$t("@76872:修复bug")}` },
  { value: "docs", label: `docs: ${$t("@76872:文档修改")}` },
  { value: "style", label: `style: ${$t("@76872:样式修改")}` },
  { value: "refactor", label: `refactor: ${$t("@76872:代码重构")}` },
  { value: "test", label: `test: ${$t("@76872:测试代码")}` },
  { value: "chore", label: `chore: ${$t("@76872:构建/工具修改")}` },
]);

// 添加默认提交信息模板相关变量
const messageTemplates = ref<string[]>([]);

// 计算最终的提交信息
const finalCommitMessage = computed(() => {
  if (!isStandardCommit.value) {
    // 如果用户没有输入提交信息，则使用默认提交信息
    return commitMessage.value || defaultCommitMessage.value;
  }

  // 构建标准化提交信息
  let message = `${commitType.value || ""}`;
  if (commitScope.value) {
    message += `(${commitScope.value})`;
  }
  message += `: ${commitDescription.value}`;

  if (commitBody.value) {
    message += `\n\n${commitBody.value}`;
  }

  if (commitFooter.value) {
    message += `\n\n${commitFooter.value}`;
  }

  return message;
});

// 计算是否有用户输入的提交信息（不包括默认提交信息）
const hasUserCommitMessage = computed(() => {
  if (!isStandardCommit.value) {
    // 普通提交模式：只有用户输入的提交信息才算有效
    return commitMessage.value.trim() !== "";
  } else {
    // 标准化提交模式：合并进行中时只需有描述，正常时需要类型+描述
    if (gitStore.isMergeInProgress) {
      return (commitDescription.value || '').trim() !== "";
    }
    return (
      (commitType.value || '').trim() !== "" && (commitDescription.value || '').trim() !== ""
    );
  }
});

// 与 QuickPushButton 共用的「一键推送可执行」判定（含选择模式无勾选/全锁定拦截，
// 不允许回退到全量提交/推送）
const quickPushHasAnyChanges = computed(() =>
  gitStore.fileList.some((file) => !isFilePathLocked(file.path, configStore.lockedFiles))
);
const quickPushHasSelectedToStage = computed(() => {
  if (!gitStore.isSelectionMode) return false;
  // 与 QuickPushButton 同口径：只选已暂存文件也允许提交
  const committable = gitStore.hasSelectedCommittable;
  if (typeof committable === "boolean") return committable;
  return (gitStore.selectedUnstagedPaths?.length ?? 0) > 0;
});
const quickPushIsPushOnly = computed(() =>
  !gitStore.isSelectionMode && !quickPushHasAnyChanges.value && (gitStore.branchAhead ?? 0) > 0
);
const quickPushLoading = computed(() =>
  !!(gitStore.isAddingFiles || gitStore.isCommiting || gitStore.isPushing)
);
const canTriggerQuickPush = computed(() =>
  !quickPushLoading.value
  && !isQuickPushDisabled({
    hasConflictedFiles: !!gitStore.hasConflictedFiles,
    hasUpstream: !!gitStore.hasUpstream,
    isSelectionMode: !!gitStore.isSelectionMode,
    hasSelectedToStage: quickPushHasSelectedToStage.value,
    isPushOnly: quickPushIsPushOnly.value,
    hasAnyChanges: quickPushHasAnyChanges.value,
    hasUserCommitMessage: hasUserCommitMessage.value,
  })
);

// 提交按钮禁用状态（与 QuickCommitButton 保持一致）
const isCommitDisabled = computed(() => {
  if (gitStore.hasConflictedFiles) return true;
  // MERGING 状态：只需要有提交信息即可
  if (gitStore.isMergeInProgress) return !hasUserCommitMessage.value;
  const hasAnyChanges = gitStore.fileList.some((f) => !isFilePathLocked(f.path, configStore.lockedFiles));
  return !hasAnyChanges || !hasUserCommitMessage.value;
});

// 占位符：普通提交输入框，根据是否开启回车自动一键提交显示提示
const commitMessagePlaceholder = computed(() => {
  const base = `${$t("@76872:输入提交信息 (默认: ")}${
    defaultCommitMessage.value
  })`;
  return autoQuickPushOnEnter.value
    ? `${base}${$t("@76872:（按回车一键推送）")}`
    : base;
});

// 占位符：标准化提交的简短描述输入框，根据是否开启回车自动一键提交显示提示
const descriptionPlaceholder = computed(() => {
  const base = $t("@76872:简短描述（必填）");
  return autoQuickPushOnEnter.value
    ? $t("@76872:简短描述（必填，按回车一键推送）")
    : base;
});

// 计算Git命令预览
const gitCommandPreview = computed(() => {
  // 基本命令
  let command = `git commit -m "${finalCommitMessage.value}"`;

  // 如果跳过钩子开关打开，添加 --no-verify 参数
  if (skipHooks.value) {
    command += " --no-verify";
  }

  return command;
});

// 使用配置信息
function updateFromConfig() {
  const config = configStore.config;
  if (config) {
    defaultCommitMessage.value = config.defaultCommitMessage || "";

    // 加载描述模板
    if (
      config.descriptionTemplates &&
      Array.isArray(config.descriptionTemplates)
    ) {
      descriptionTemplates.value = config.descriptionTemplates;
    }

    // 加载作用域模板
    if (config.scopeTemplates && Array.isArray(config.scopeTemplates)) {
      scopeTemplates.value = config.scopeTemplates;
    }

    // 加载提交信息模板
    if (config.messageTemplates && Array.isArray(config.messageTemplates)) {
      messageTemplates.value = config.messageTemplates;
    }
  }
}

// 使用模板
function useTemplate(template: string) {
  commitDescription.value = template;
  descriptionDialogVisible.value = false;
}

// 使用作用域模板
function useScopeTemplate(template: string) {
  commitScope.value = template;
  scopeDialogVisible.value = false;
}

// 打开设置弹窗
function openDescriptionSettings() {
  descriptionDialogVisible.value = true;
}

// 打开作用域设置弹窗
function openScopeSettings() {
  scopeDialogVisible.value = true;
}

// 显示推送成功提示（保留兼容性）

// 清空提交字段
function clearCommitFields() {
  commitMessage.value = "";
  commitDescription.value = "";
  commitBody.value = "";
  commitFooter.value = "";
  // 重置提交类型为 feat
  commitType.value = "feat";

  // 如果开启了自动设置默认提交信息，则自动填充
  if (configStore.autoSetDefaultMessage && configStore.defaultCommitMessage) {
    if (isStandardCommit.value) {
      // 标准化提交模式：填充到简短描述
      commitDescription.value = configStore.defaultCommitMessage;
    } else {
      // 普通提交模式：填充到提交信息
      commitMessage.value = configStore.defaultCommitMessage;
    }
  }
}

// 处理QuickPushButton的推送后事件
// 暂存/提交阶段的反馈由左侧「暂存 / 提交 / 推送」按钮自己的 loading 承担
// （gitStore.isAddingFiles / isCommiting / isPushing），不再盖全屏遮罩。
function handleQuickPushAfter(success: boolean) {
  if (success) {
    // 等待分支状态刷新完成
    isUpdatingStatus.value = true;
    try {
      // 延时确保所有状态都已更新
      setTimeout(async () => {
        try {
          // 分支状态刷新完成，不再显示成功提示
          console.log($t("@76872:推送成功，状态已更新"));
        } catch (error) {
          console.error("一键推送后处理失败:", error);
        } finally {
          isUpdatingStatus.value = false;
        }
      }, 1000);
    } catch (error) {
      console.error("一键推送后处理失败:", error);
      isUpdatingStatus.value = false;
    }
  }
}

// 使用默认提交信息模板
function useMessageTemplate(template: string) {
  // 设置为当前提交信息
  commitMessage.value = template;
  // 关闭弹窗
  defaultMessageDialogVisible.value = false;
}

// 处理回车键事件 - 自动一键提交
async function handleEnterKey(event: KeyboardEvent) {
  // 只在开启自动一键提交时处理
  if (!autoQuickPushOnEnter.value) {
    return;
  }

  // 输入法组字中（isComposing / keyCode 229）的 Enter 属于选词确认，跳过
  if (event.isComposing || event.keyCode === 229) {
    return;
  }

  // 长按重复不重复触发
  if (event.repeat) {
    return;
  }

  // 只在按下 Enter 键时处理（不包括 Shift+Enter）；额外支持 Ctrl/Cmd+Enter 显式触发
  if (event.key !== "Enter" || event.shiftKey) {
    return;
  }
  const isPlainEnter = !event.ctrlKey && !event.metaKey && !event.altKey;
  const isCtrlOrMetaEnter = (event.ctrlKey || event.metaKey) && !event.altKey;
  if (!isPlainEnter && !isCtrlOrMetaEnter) {
    return;
  }

  // 与旧行为一致：普通模式回车只负责「有本地变更要提交」的暂存→提交→推送；
  // 纯推送（本地已提交、只差推送）交给按钮，不静默推出已有提交
  if (!gitStore.isSelectionMode && !quickPushHasAnyChanges.value) {
    return;
  }

  // 与点击共用同一套执行前检查：操作进行中、按钮禁用（含选择模式无勾选/全锁定）
  // 一律不触发，也不拦截默认换行
  if (!canTriggerQuickPush.value) {
    return;
  }

  event.preventDefault(); // 阻止默认的换行行为

  try {
    await gitActionButtonsRef.value?.triggerQuickPush();
  } catch (error) {
    console.error("回车自动一键提交失败:", error);
  }
}

// ...
async function setDefaultFromTemplate(template: string) {
  try {
    const success = await configStore.saveDefaultMessage(template);
    if (success) {
      ElMessage.success($t("@76872:默认提交信息设置成功"));
    }
  } catch (error) {
    ElMessage.error(
      `${$t("@76872:设置默认提交信息失败: ")}${(error as Error).message}`
    );
  }
}

// 监听待处理的合并消息，当合并失败时自动填充到提交表单
watch(
  () => gitStore.pendingMergeMessage,
  (newMessage) => {
    if (newMessage) {
      // 标准化模式：清空类型，填入简短描述；普通模式：填入提交信息框
      if (isStandardCommit.value) {
        commitType.value = '';
        commitDescription.value = newMessage;
      } else {
        commitMessage.value = newMessage;
      }
      // 清空待处理消息，避免重复填充
      gitStore.pendingMergeMessage = '';
      ElMessage.info($t('@76872:已自动填充合并提交信息'));
    }
  }
);

onMounted(async () => {
  // 标准化提交、跳过钩子、回车自动提交现在由 configStore 统一管理

  // autoClosePushModal 现在由 configStore 统一管理，不需要在这里加载

  // 监听配置变化并更新
  watch(() => configStore.config, updateFromConfig, { immediate: true });

  // 确保配置已加载
  if (!configStore.config) {
    await configStore.loadConfig();
  }

  // 如果开启了自动设置默认提交信息，且当前提交信息为空，则自动填充
  if (
    configStore.autoSetDefaultMessage &&
    configStore.defaultCommitMessage
  ) {
    if (isStandardCommit.value) {
      // 标准化提交模式：填充到简短描述
      if (!commitDescription.value) {
        commitDescription.value = configStore.defaultCommitMessage;
      }
    } else {
      // 普通提交模式：填充到提交信息
      if (!commitMessage.value) {
        commitMessage.value = configStore.defaultCommitMessage;
      }
    }
  }

  // 检查是否有待处理的合并消息（合并冲突时自动填充）
  if (gitStore.pendingMergeMessage) {
    if (isStandardCommit.value) {
      commitType.value = '';
      commitDescription.value = gitStore.pendingMergeMessage;
    } else {
      commitMessage.value = gitStore.pendingMergeMessage;
    }
    gitStore.pendingMergeMessage = '';
    ElMessage.info($t('@76872:已自动填充合并提交信息'));
  }
});

// 添加提交设置弹窗状态变量（已移至用户设置弹窗）

// 向父组件暴露方法已移除，配置编辑器已封装到ConfigEditorButton组件中

// 查询描述模板的函数
function queryDescriptionTemplates(
  queryString: string,
  callback: (suggestions: any[]) => void
) {
  const templateResults = queryString
    ? descriptionTemplates.value
        .filter((template) =>
          template.toLowerCase().includes(queryString.toLowerCase())
        )
        .map((template) => ({ value: template }))
    : descriptionTemplates.value.map((template) => ({ value: template }));

  // 添加设置选项到下拉列表
  const results = [
    ...templateResults,
    { value: "⚙️ 管理模板…", isSettings: true },
  ];
  callback(results);
}

// 查询作用域模板的函数
function queryScopeTemplates(
  queryString: string,
  callback: (suggestions: any[]) => void
) {
  const templateResults = queryString
    ? scopeTemplates.value
        .filter((template) =>
          template.toLowerCase().includes(queryString.toLowerCase())
        )
        .map((template) => ({ value: template }))
    : scopeTemplates.value.map((template) => ({ value: template }));

  // 添加设置选项到下拉列表
  const results = [
    ...templateResults,
    { value: "⚙️ 管理模板…", isSettings: true },
  ];
  callback(results);
}

// 处理描述选择
function handleDescriptionSelect(item: {
  value: string;
  isSettings?: boolean;
}) {
  if (item.isSettings) {
    openDescriptionSettings();
    // 清空输入框中的设置选项文本
    commitDescription.value = "";
  } else {
    commitDescription.value = item.value;
  }
}

// 处理作用域选择
function handleScopeSelect(item: { value: string; isSettings?: boolean }) {
  if (item.isSettings) {
    openScopeSettings();
    // 清空输入框中的设置选项文本
    commitScope.value = "";
  } else {
    commitScope.value = item.value;
  }
}

// 查询提交信息模板的函数
function queryMessageTemplates(
  queryString: string,
  callback: (suggestions: any[]) => void
) {
  const templateResults = queryString
    ? messageTemplates.value
        .filter((template) =>
          template.toLowerCase().includes(queryString.toLowerCase())
        )
        .map((template) => ({ value: template }))
    : messageTemplates.value.map((template) => ({ value: template }));

  // 添加设置选项到下拉列表
  const results = [
    ...templateResults,
    { value: "⚙️ 管理模板…", isSettings: true },
  ];
  callback(results);
}

// 处理提交信息选择
function handleMessageSelect(item: { value: string; isSettings?: boolean }) {
  if (item.isSettings) {
    defaultMessageDialogVisible.value = true;
    // 清空输入框中的设置选项文本
    commitMessage.value = "";
  } else {
    commitMessage.value = item.value;
  }
}
</script>

<template>
  <div class="card app-card" :class="{ 'is-pushing': gitStore.isPushing }">
    <div class="card-header app-card-header">
      <div class="header-left">
        <GitActionButtons
          v-if="gitStore.userName !== '' && gitStore.userEmail !== ''"
          ref="gitActionButtonsRef"
          :has-user-commit-message="hasUserCommitMessage"
          :final-commit-message="finalCommitMessage"
          :skip-hooks="skipHooks"
          :ai-generating="aiQuickPushing"
          @after-commit="
            (success) => {
              if (success) clearCommitFields();
            }
          "
          @after-push="handleQuickPushAfter"
          @clear-fields="clearCommitFields"
          @ai-quick-push="handleAiQuickPush"
        />
      </div>
      <!-- 「命令历史」与「Git 操作」2026-10-06 搬到顶栏（App.vue）：这个面板在
           "无事可做"时会整块收起，那两个入口必须常驻 —— 否则工作区干净时
           连 pull / fetch / merge 都点不到。
           2026-10-06：✨「AI 生成提交信息」也从这条工具条搬进了输入框那一行
           （见下面 type-scope-container / description-container 末尾）——
           它生成的就是这个输入框的内容，放在输入框里语义更直接，也省掉一条
           只放一个图标的空工具条。 -->
    </div>

    <div class="card-content app-card-content">
      <div class="layout-container">
        <!-- AI 生成期间上下文变化：保留生成内容但不自动提交 -->
        <div v-if="aiStaleContext" class="ai-stale-notice" role="status">
          <span class="ai-stale-text">{{ $t('@13D1C:上下文已变化，未自动提交') }}</span>
          <el-button
            size="small"
            type="primary"
            plain
            :loading="aiQuickPushing"
            @click="handleAiQuickPush"
          >
            {{ $t('@13D1C:按当前选择重新生成') }}
          </el-button>
        </div>
        <!-- 如果没有配置Git用户信息，显示提示 -->
        <div
          v-if="gitStore.userName === '' || gitStore.userEmail === ''"
          class="git-config-warning"
        >
          <el-alert
            :title="$t('@76872:Git用户信息未配置')"
            type="warning"
            :closable="false"
            show-icon
          >
            <p>
              {{
                $t(
                  "@76872:您需要配置Git用户名和邮箱才能提交代码。请使用以下命令配置："
                )
              }}
            </p>
            <pre class="config-command">
git config --global user.name "Your Name"
git config --global user.email "your.email@example.com"</pre
            >
          </el-alert>
        </div>

        <!-- 正常的提交区域，仅在Git用户信息已配置时显示 -->
        <template v-else>
          <!-- MERGING 状态提示 -->
          <div v-if="gitStore.isMergeInProgress" class="merge-in-progress-banner">
            <el-alert
              :title="$t('@76872:合并进行中')"
              type="warning"
              :closable="false"
              show-icon
            >
              <span>{{ $t('@76872:分支合并尚未完成，请输入提交信息后点击「提交」按钮完成合并。') }}</span>
            </el-alert>
          </div>
          <!-- 左侧：提交表单 -->
          <div class="commit-section">
            <!-- 普通提交表单 -->
            <div v-if="!isStandardCommit" class="commit-form">
              <div class="description-container">
                <el-autocomplete
                  v-model="commitMessage"
                  :fetch-suggestions="queryMessageTemplates"
                  :placeholder="commitMessagePlaceholder"
                  type="textarea"
                  :rows="3"
                  resize="none"
                  class="commit-message-input"
                  @select="handleMessageSelect"
                  @keydown="handleEnterKey"
                />
                <!-- 普通模式（3 行 textarea）**不能**像标准模式那样走 suffix 插槽：
                     EP 的 el-input 在 type="textarea" 时切到 el-textarea 分支，
                     suffix 插槽被 v-if 短路，整个 .el-input__suffix 容器根本不渲染
                     （实测 dump 出来只有 textarea 元素 + 两个 v-if 注释）。
                     所以这里回到绝对定位：贴框内右上角，靠 padding-right 让开。
                     类名刻意区分（ai-suffix-btn--ta），别和标准模式共用 ——
                     两者的定位机制完全不同，共用一套样式会在其中一个上失效。 -->
                <IconButton
                  custom-class="ai-suffix-btn ai-suffix-btn--ta"
                  :tooltip="$t('@76872:AI生成提交信息')"
                  size="small"
                  :disabled="aiGenerating"
                  @click="handleAiGenerateCommit"
                >
                  <el-icon v-if="aiGenerating" class="is-loading"><Loading /></el-icon>
                  <Bot v-else size="1em" />
                </IconButton>
              </div>
            </div>

            <!-- 标准化提交表单 -->
            <div v-else class="standard-commit-form">
              <div class="standard-commit-header">
                <div class="type-scope-container">
                  <el-select
                    v-model="commitType"
                    :placeholder="$t('@76872:提交类型')"
                    class="type-select"
                    clearable
                  >
                    <el-option
                      v-for="item in commitTypeOptions"
                      :key="item.value"
                      :label="item.label"
                      :value="item.value"
                    />
                  </el-select>

                  <div class="scope-wrapper">
                    <el-autocomplete
                      v-model="commitScope"
                      :fetch-suggestions="queryScopeTemplates"
                      :placeholder="$t('@76872:作用域（可选）')"
                      class="scope-input"
                      clearable
                      @select="handleScopeSelect"
                    />
                  </div>

                  <!-- 将简短描述放入同一行 -->
                  <div class="description-container description-inline">
                    <el-autocomplete
                      v-model="commitDescription"
                      :fetch-suggestions="queryDescriptionTemplates"
                      :placeholder="descriptionPlaceholder"
                      class="description-input"
                      clearable
                      @select="handleDescriptionSelect"
                      @keydown="handleEnterKey"
                    >
                      <!-- 2026-10-06：✨ 从「输入框外侧的兄弟节点」搬进输入框**边框内部**
                           （el-input 的 suffix 插槽）。
                           改前它是 .description-container 里紧挨 .el-input__wrapper 的
                           兄弟节点，靠 flex 的 gap 5px + 按钮自身边距隔开 ——
                           实测按钮左边缘 x=1564、输入框右边缘 x=1556，
                           `btnOutsideRight=true`，也就是浮在框外，读起来像"框旁边多一颗钮"。
                           放进 suffix 之后它就是框的一部分，和 clear 图标（EP 自己就在
                           .el-input__suffix 里）同列，hover/聚焦时一起被框包住。
                           尺寸仍用 small(28)：输入框高 40，28 上下各留 6px。 -->
                      <template #suffix>
                        <IconButton
                          custom-class="ai-suffix-btn"
                          :tooltip="$t('@76872:AI生成提交信息')"
                          size="small"
                          :disabled="aiGenerating"
                          @click="handleAiGenerateCommit"
                        >
                          <el-icon v-if="aiGenerating" class="is-loading"><Loading /></el-icon>
                          <Bot v-else size="1em" />
                        </IconButton>
                      </template>
                    </el-autocomplete>
                  </div>
                </div>
              </div>

              <!-- 添加展开/收起高级选项的控制按钮 -->
              <button
                type="button"
                class="advanced-options-toggle"
                :aria-expanded="showAdvancedFields"
                @click="showAdvancedFields = !showAdvancedFields"
              >
                <span>{{
                  showAdvancedFields
                    ? $t("@76872:收起")
                    : $t("@76872:正文及页脚")
                }}</span>
                <el-icon
                  class="toggle-icon"
                  :class="{ 'is-active': showAdvancedFields }"
                >
                  <ArrowDown />
                </el-icon>
              </button>

              <!-- 使用过渡效果包装高级字段 -->
              <div v-show="showAdvancedFields" class="advanced-fields">
                <el-input
                  v-model="commitBody"
                  type="textarea"
                  :rows="4"
                  :placeholder="
                    $t('@76872:正文（可选）：详细描述本次提交的内容和原因')
                  "
                  class="body-input"
                  clearable
                />

                <el-input
                  v-model="commitFooter"
                  :placeholder="$t('@76872:页脚（可选）：如 Closes #123')"
                  class="footer-input"
                  clearable
                />
              </div>
            </div>

            <GitCommandPreview
              v-if="!isCommitDisabled"
              :command="gitCommandPreview"
              :title="$t('@76872:提交命令预览：')"
              placeholder='git commit -m "<提交信息>"'
            />
          </div>
        </template>
      </div>
    </div>
  </div>

  <!-- 简短描述模板设置 -->
  <TemplateManager
    v-model:visible="descriptionDialogVisible"
    type="description"
    :title="$t('@76872:简短描述模板设置')"
    :placeholder="$t('@76872:输入新模板内容')"
    :edit-placeholder="$t('@76872:编辑模板内容')"
    :empty-description="$t('@76872:暂无保存的模板')"
    @use-template="useTemplate"
  />

  <!-- 作用域设置弹窗 -->
  <TemplateManager
    v-model:visible="scopeDialogVisible"
    type="scope"
    :title="$t('@76872:作用域模板设置')"
    :placeholder="$t('@76872:输入新作用域模板')"
    :edit-placeholder="$t('@76872:编辑作用域模板内容')"
    :empty-description="$t('@76872:暂无保存的作用域')"
    @use-template="useScopeTemplate"
  />

  <!-- 默认提交信息设置弹窗 -->
  <TemplateManager
    v-model:visible="defaultMessageDialogVisible"
    type="message"
    :title="$t('@76872:默认提交信息设置')"
    :placeholder="$t('@76872:输入新模板内容')"
    :edit-placeholder="$t('@76872:编辑模板内容')"
    :empty-description="$t('@76872:暂无保存的模板')"
    :show-default-section="true"
    :show-help-text="true"
    @use-template="useMessageTemplate"
    @set-default="setDefaultFromTemplate"
  />

  <!-- 状态更新指示器 -->
  <transition name="el-fade-in-linear">
    <div v-if="isUpdatingStatus" class="status-updating-indicator">
      <el-icon class="is-loading"><Loading /></el-icon>
      <span>{{ $t("@76872:更新状态中...") }}</span>
    </div>
  </transition>

  <!-- 成功提示组件 -->
  <SuccessModal
    :visible="successState.visible"
    :text="successState.text"
    :description="successState.description"
  />

  <!-- 状态更新指示器 -->
  <transition name="el-fade-in-linear">
    <div v-if="isUpdatingStatus" class="status-updating-indicator">
      <el-icon class="is-loading"><Loading /></el-icon>
      <span>{{ $t("@76872:更新状态中...") }}</span>
    </div>
  </transition>
</template>

<style scoped lang="scss">
.header-left {
  display: flex;
  align-items: center;
  gap: var(--spacing-md);

  h2 {
    margin: 0;
  }
}
/* ✨「AI 生成提交信息」现在住在 el-input 的 suffix 插槽里（2026-10-06）。
   必须用 :deep() —— 类名是通过 IconButton 的 customClass prop 落到的
   它内部那个 <button> 上，不是 CommitForm 模板里的直接子元素，
   scoped 的 [data-v-xxx] 属性不会自动加到它身上。

   suffix 里已经有一颗 EP 的 clear 图标（.el-input__clear），所以：
     · 不写 border —— 否则框内凭空多一道竖线，和 clear 图标打架
     · margin-right: 0 —— suffix-inner 自己已有间距（EP 给图标留的）
     · flex-shrink: 0 —— 输入框 flex:1，窗口窄时按钮会被压扁
   顺带把原先的两条 ai-inline-btn / ai-inline-btn--top 一起删了：
   按钮不再浮在框外，align-self 那套修正的前提（"被 3 行 textarea 拉到垂直中间"）
   已经不存在。 */
:deep(.ai-suffix-btn) {
  flex-shrink: 0;
  border: none;
  margin-right: 0;
}

/* 普通模式（textarea）：EP 不渲染 suffix 容器（见模板里的注释），
   改由 .commit-form 的 position:relative + 这里的绝对定位贴进框内右上角。
   top/right 的取值让 28px 按钮和 3 行 textarea 的上沿留白对齐
   （textarea 自身 padding-top 约 5px + 边框 1px，所以是 6 / 9）。 */
:deep(.ai-suffix-btn--ta) {
  position: absolute;
  top: 6px;
  right: 9px;
  z-index: 1;
}

/* 普通模式下 .description-container 只是壳，要给它开定位上下文 */
.commit-form .description-container {
  position: relative;
}

.card.app-card {
  --input-bg: var(--bg-panel);
  --input-border: transparent;
  --input-border-hover: var(--border-input-hover);
  --input-border-focus: var(--color-primary);
  box-shadow: none;
}

.card .card-header {
  padding: 12px var(--spacing-lg) 6px;
}

.card-content {
  padding: 6px var(--spacing-lg) 0;
  overflow-y: auto;
  flex: 1;
}

/* 无事可做时"整块收起"不在这里做 —— 2026-10-06 起改为在 `.commit-form-panel`
   （App.vue）上用 grid-template-rows: 1fr↔0fr 整体收，判据同样是
   `gitStore.commitAreaIdle`。原因：原先只收 .header-left + .card-content、
   刻意留着 header 右侧三个图标（"干净工作区正是想 pull/fetch 的时刻"），
   而那两个入口（命令历史 / Git 操作）已经搬到常驻顶栏了，于是这个面板可以整块收掉，
   连 header 那条只剩 ✨ AI 生成提交信息的工具条一起 —— 那个按钮在"没有变更"时
   本来就没意义。收起机制的注释见 App.vue 的 `.commit-form-panel:not(--empty)`。 */

.layout-container {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-base);
  height: 100%;
}

.commit-section {
  flex: 1;
  width: 100%;
  min-width: 0; /* 防止子元素撑开 */
}

.standard-commit-form {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-base);
  margin-bottom: var(--spacing-base);
}

.standard-commit-header {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm);
  width: 100%;
}

.type-scope-container {
  display: flex;
  gap: var(--spacing-base);
  width: 100%;
  align-items: stretch;
}

.type-select {
  width: 180px;
}

.scope-wrapper {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 130px;
}

.commit-form {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-base);
}

.description-container {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  background: transparent;
  border-radius: var(--radius-xl);
  box-shadow: none;
  transition: var(--transition-ui-slow);
}

/* 行内模式（与类型/作用域同一行） */
.description-container.description-inline {
  flex: 1;
  min-width: 0;
  background: transparent;
  box-shadow: none;
}
.description-container.description-inline:hover {
  box-shadow: none;
}

.description-container:hover {
  // border-color: var(--color-primary);
  box-shadow: none;
}

/* 简短描述输入框样式 */
:deep(.description-input) {
  flex-grow: 1;

  .el-input__wrapper {
    border-radius: var(--radius-lg);
    background: var(--input-bg);
    border: 1px solid var(--input-border);
    box-shadow: none;
    transition: var(--transition-ui-fast);
    height: 40px; /* 统一高度，与其它输入保持一致 */
  }

  .el-input__wrapper:hover {
    border-color: var(--input-border-hover);
  }

  .el-input__wrapper.is-focus {
    border-color: var(--input-border-focus);
    box-shadow: var(--focus-ring);
  }

  .el-input__inner {
    
    font-weight: 500;
    height: 34px;
  }

  .el-input__inner::placeholder {
    color: var(--text-placeholder);
    font-weight: normal;
  }
}

/* 提交类型选择框样式 */
/* 三件套（类型 / 作用域 / 简短描述）统一中性描边 + 主色聚焦。
   改前分别写死 danger 红 / success 绿 / primary 蓝，三种语义色并排却都不表达
   真实状态 —— 红框会被读成「这里填错了」，而它只是提交类型选择器。 */
:deep(.type-select) {
  .el-select__wrapper {
    border-radius: var(--radius-lg);
    background: var(--input-bg);
    border: 1px solid var(--input-border);
    box-shadow: none;
    transition: var(--transition-ui-fast);
    height: 40px; /* 统一高度 */
  }

  .el-select__wrapper:hover {
    border-color: var(--input-border-hover);
  }

  .el-select__wrapper.is-focus {
    border-color: var(--input-border-focus);
    box-shadow: var(--focus-ring);
  }

  .el-select__inner {
    
    font-weight: 500;
  }

  .el-select__inner::placeholder {
    color: var(--text-placeholder);
    font-weight: normal;
  }
}

/* 作用域输入框样式 */
:deep(.scope-input) {
  flex-grow: 1;

  .el-input__wrapper {
    border-radius: var(--radius-lg);
    background: var(--input-bg);
    border: 1px solid var(--input-border);
    box-shadow: none;
    transition: var(--transition-ui-fast);
    height: 40px; /* 统一高度 */
  }

  .el-input__wrapper:hover {
    border-color: var(--input-border-hover);
  }

  .el-input__wrapper.is-focus {
    border-color: var(--input-border-focus);
    box-shadow: var(--focus-ring);
  }

  .el-input__inner {
    
    font-weight: 500;
  }

  .el-input__inner::placeholder {
    color: var(--text-placeholder);
    font-weight: normal;
  }
}

/* 提交信息输入框样式 */
:deep(.commit-message-input) {
  border-radius: var(--radius-xl);

  .el-textarea__inner {
    border-radius: var(--radius-lg);
    background: var(--input-bg);
    border: 1px solid var(--input-border);
    box-shadow: none;

    font-weight: 500;
    transition: var(--transition-ui-fast);
    /* 右侧给框内的 ✨ 让出 28 + 10 = 38px，否则文字会顶到按钮底下。
       padding 只加 padding-right，不动上下 —— 上下有原生 padding，
       加了会改 textarea 的 min-height 计算（EP 按 padding 算高度）。 */
    padding-right: 38px;
  }

  .el-textarea__inner:hover {
    border-color: var(--input-border-hover);
  }

  .el-textarea__inner:focus-visible {
    border-color: var(--input-border-focus);
    box-shadow: var(--focus-ring);
    outline: none;
  }

  .el-textarea__inner::placeholder {
    color: var(--text-placeholder);
    font-weight: normal;
  }
}

:deep(.commit-message-input):hover {
  box-shadow: none;
}


.git-config-warning {
  width: 100%;
}

/* 上下文变化提示：行内提示条，不做卡片装饰 */
.ai-stale-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-base);
  padding: var(--spacing-xs) 0;
  font-size: var(--font-size-sm);
  color: var(--color-warning, #e6a23c);
}

.ai-stale-text {
  color: var(--text-primary);
}

.merge-in-progress-banner {
  width: 100%;
  margin-bottom: var(--spacing-base);
}

.config-command {
  background-color: var(--bg-code-dark);
  color: #f8f8f2;
  font-family: var(--font-mono);
  padding: var(--spacing-base);
  border-radius: var(--radius-base);
  margin-top: var(--spacing-base);
  white-space: pre;
}

.advanced-options-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  align-self: flex-start;
  border: none;
  background: transparent;
  padding: 4px 0;
  font: inherit;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  cursor: pointer;
  transition: color var(--transition-fast);
}

.advanced-options-toggle:hover { color: var(--color-primary); }

.toggle-icon {
  margin-left: var(--spacing-base);
  transition: transform var(--transition-slow) ease;
  font-size: var(--font-size-sm);
}

.toggle-icon.is-active {
  transform: rotate(180deg);
}

.advanced-fields {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-base);
  animation: fade-in var(--transition-slow) ease-in-out;
}

@keyframes fade-in {
  from {
    opacity: 0;
    transform: translateY(-10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}


.commit-section {
  flex: 1;
  width: 100%;
  min-width: 0; /* 防止子元素撑开 */
}

/* 配置编辑器加载动画 */
.is-loading {
  animation: rotating 2s linear infinite;
}

@keyframes rotating {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

.save-btn {
  border-radius: var(--radius-md);
  font-weight: 500;
  min-width: 100px;
  transition: var(--transition-ui-slow);

  &:hover {
    transform: scale(1.02);
    box-shadow: var(--shadow-md);
  }
  
  &:active {
    transform: scale(0.98);
  }
  
  &:focus-visible {
    outline: var(--focus-outline);
    outline-offset: 2px;
  }
}
</style>
