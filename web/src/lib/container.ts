import type { DetectedImage, RepoPatchInput } from '../../../src/api/types.js';
import { containerImageProblem } from '../../../src/config/flow.js';
import { t } from '../../../src/i18n.js';
import type { RepoContainer } from '../../../src/store/types.js';

// The runtime environment of a repo on the dashboard: the container image its commands and
// service run in (`Repo.container`), set or cleared by PATCH /api/repos/:id, and what the repo
// card and the wizard say of it.

/** The runtime environment form, as typed: the image box; blank, saving clears the image. */
export interface ContainerForm {
  image: string;
}

/** The form for the image the repo registered; a blank box when it has none. */
export function containerFormInit(container: RepoContainer | null): ContainerForm {
  return { image: container?.image ?? '' };
}

/** The form cleared: saved like this, the repo has no image and its commands run here again. */
export function emptyContainerForm(): ContainerForm {
  return { image: '' };
}

/** Whether the image box is blank, so that clearing it would change nothing. */
export function containerFormBlank(form: ContainerForm): boolean {
  return form.image.trim() === '';
}

/**
 * What keeps the form from being saved, by the rule the API checks (`containerImageProblem`) on
 * the image trimmed as the API trims it; null when nothing does. A blank box is no problem: it
 * clears the image.
 */
export function containerFormProblem(form: ContainerForm): string | null {
  const image = form.image.trim();
  return image === '' ? null : containerImageProblem(image);
}

/**
 * The body of PATCH /api/repos/:id for the form, `container` only: the image trimmed, or null
 * for a blank box, which clears it. For a form without a problem (`containerFormProblem`).
 */
export function containerPatch(form: ContainerForm): Pick<RepoPatchInput, 'container'> {
  const image = form.image.trim();
  return { container: image === '' ? null : { image } };
}

/** Whether saving the form would change the image the repo registered (`saved`). */
export function containerFormChanged(form: ContainerForm, saved: RepoContainer | null): boolean {
  return form.image.trim() !== (saved?.image ?? '');
}

/** The form with the image detecting suggested in it. */
export function adoptContainerSuggestion(suggestion: Pick<DetectedImage, 'image'>): ContainerForm {
  return { image: suggestion.image };
}

/** Whether the image box holds the suggestion already, so that adopting it would change nothing. */
export function containerSuggestionAdopted(
  form: ContainerForm,
  suggestion: Pick<DetectedImage, 'image'>,
): boolean {
  return form.image.trim() === suggestion.image;
}

/** The name of the card's row and of the form. */
export function containerLabel(): string {
  return t({ zh: '运行环境', en: 'Runtime environment' });
}

/** The heading of the card's form. */
export function containerFormTitle(): string {
  return t({ zh: '设置运行环境', en: 'Set the runtime environment' });
}

/** The image box's label. */
export function containerImageLabel(): string {
  return t({ zh: '容器镜像', en: 'Container image' });
}

/** What registering an image does and asks for, by the image box. */
export function containerHint(): string {
  return t({
    zh: '登记了镜像后，准备命令、检查命令和服务都在镜像的容器里运行，本机要装好 docker；服务要监听 0.0.0.0，只监听 127.0.0.1 时映射到本机的端口连不上。镜像照 docker 的写法，比如 node:24、ghcr.io/org/tool:1.2。留空保存就清除镜像，命令回到本机的 shell 里运行。改动对之后开始的命令生效。',
    en: "With an image registered, the setup and verify commands and the service run in containers of it, and this machine needs docker; the service must listen on 0.0.0.0, as the port mapped to this machine cannot reach it on 127.0.0.1 only. Write the image as docker does, such as node:24 or ghcr.io/org/tool:1.2. Saved blank, the image is cleared and the commands run in this machine's shell again. Changes apply to commands started afterwards.",
  });
}

/**
 * The repo's runtime environment as its card shows it: the image registered, null when none, and
 * a note on where the commands run.
 */
export function containerSummary(container: RepoContainer | null): {
  image: string | null;
  note: string;
} {
  if (!container) {
    return {
      image: null,
      note: t({
        zh: '没有登记镜像：命令和服务在本机的 shell 里运行',
        en: "No image registered: the commands and the service run in this machine's shell",
      }),
    };
  }
  return {
    image: container.image,
    note: t({
      zh: '准备命令、检查命令和服务都在这个镜像的容器里运行，本机要装好 docker',
      en: 'The setup and verify commands and the service run in containers of this image; this machine needs docker',
    }),
  };
}

/** The card's link that opens the form: setting an image, or changing the one registered. */
export function containerEditLabel(container: RepoContainer | null): string {
  return container ? t({ zh: '修改', en: 'Change' }) : t({ zh: '设置', en: 'Set' });
}

/** What comes before the image detecting suggested. */
export function containerSuggestionLead(): string {
  return t({ zh: '按项目文件建议：', en: 'Suggested by the project files: ' });
}

/** Said by the suggestion once the image box holds it. */
export function containerSuggestionAdoptedNote(): string {
  return t({ zh: '输入框里已经是这条建议', en: 'The box holds it already' });
}

/**
 * What the form says when detecting from the files committed on the target branch `branch`
 * suggested no image. `skipped`: why each file read gave none (`RepoDetection.imageSkipped`, in
 * the Master's language), listed as they are; empty when none of the files is there, which the
 * note says instead. Only whether it is empty matters here, never its wording.
 */
export function containerNoSuggestionNote(branch: string, skipped: readonly string[]): string {
  if (skipped.length === 0) {
    return t({
      zh: `目标分支 ${branch} 上提交的 .devcontainer/devcontainer.json、.devcontainer.json、.nvmrc、.node-version、.python-version、.tool-versions 推不出镜像，没有建议；需要时自己填写。`,
      en: `The .devcontainer/devcontainer.json, .devcontainer.json, .nvmrc, .node-version, .python-version and .tool-versions committed on the target branch ${branch} suggest no image; type one in if the project needs it.`,
    });
  }
  return t({
    zh: `读了目标分支 ${branch} 上提交的这些文件，没有建议：${skipped.join('；')}。需要时自己填写。`,
    en: `The files committed on the target branch ${branch} were read, but none suggests an image: ${skipped.join('; ')}. Type one in if the project needs it.`,
  });
}

/**
 * What saving the form does that is worth a warning: clearing the image the repo registered,
 * which takes its commands back to this machine's shell. null otherwise.
 */
export function containerClearWarning(
  form: ContainerForm,
  saved: RepoContainer | null,
): string | null {
  if (!saved || !containerFormBlank(form)) return null;
  return t({
    zh: `保存后清除镜像 ${saved.image}：命令和服务回到本机的 shell 里运行`,
    en: `Saving clears the image ${saved.image}: the commands and the service go back to this machine's shell`,
  });
}

/** The save button's text; `busy`: the request is under way. */
export function containerSaveLabel(busy: boolean): string {
  return busy ? t({ zh: '保存中…', en: 'Saving…' }) : t({ zh: '保存', en: 'Save' });
}

/** Where the card's form stands, which its buttons go by. */
export interface ContainerButtonsState {
  /** Saving the form would change the image the repo registered (`containerFormChanged`). */
  changed: boolean;
  /** What keeps the form from being saved (`containerFormProblem`). */
  problem: string | null;
  /** The form is being saved. */
  busy: boolean;
  /** The repo's latest trial is still under way, or being started. */
  trying: boolean;
}

/**
 * Whether the save button cannot be clicked: there is nothing to save, or it cannot be saved. A
 * trial under way does not stop it.
 */
export function containerSaveDisabled(state: ContainerButtonsState): boolean {
  return state.busy || !state.changed || state.problem !== null;
}

/**
 * Whether the second button cannot be clicked. Unlike saving, it does not need the form to have
 * changed: unchanged, it tries the environment the repo registered without saving.
 */
export function containerTryDisabled(state: ContainerButtonsState): boolean {
  return state.busy || state.trying || state.problem !== null;
}

/**
 * The second button's text. `changed`: it saves the form, then tries the saved commands in the
 * environment saved; otherwise it only tries them in the environment the repo registered.
 */
export function containerSaveTryLabel(changed: boolean): string {
  return changed ? t({ zh: '保存并试运行', en: 'Save and try' }) : t({ zh: '试运行', en: 'Try' });
}

/**
 * Why the second button cannot be clicked while the repo's latest trial is still under way;
 * `changed` as for its text (`containerSaveTryLabel`).
 */
export function containerTrialRunningNote(changed: boolean): string {
  return changed
    ? t({
        zh: '试运行还没结束，等它跑完再保存并试运行，或者先只保存',
        en: 'A trial is still under way: wait for it to end to save and try, or only save for now',
      })
    : t({
        zh: '试运行还没结束，等它跑完再试运行',
        en: 'A trial is still under way: wait for it to end to try again',
      });
}
