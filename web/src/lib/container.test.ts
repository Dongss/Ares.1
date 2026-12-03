import { afterEach, describe, expect, it } from 'vitest';
import { containerImageProblem, MAX_CONTAINER_IMAGE_LENGTH } from '../../../src/config/flow.js';
import { setLang } from '../../../src/i18n.js';
import {
  adoptContainerSuggestion,
  containerClearWarning,
  containerEditLabel,
  containerFormBlank,
  containerFormChanged,
  containerFormInit,
  containerFormProblem,
  containerFormTitle,
  containerHint,
  containerImageLabel,
  containerLabel,
  containerNoSuggestionNote,
  containerPatch,
  containerSaveDisabled,
  containerSaveLabel,
  containerSaveTryLabel,
  containerSuggestionAdopted,
  containerSuggestionAdoptedNote,
  containerSuggestionLead,
  containerSummary,
  containerTrialRunningNote,
  containerTryDisabled,
  emptyContainerForm,
} from './container.js';

afterEach(() => setLang('zh'));

const CHINESE = /[一-鿿]/;
const node = { image: 'node:24' };

describe('the runtime environment form', () => {
  it('starts from the image the repo registered, blank without one', () => {
    expect(containerFormInit(node)).toEqual({ image: 'node:24' });
    expect(containerFormInit(null)).toEqual({ image: '' });
    expect(emptyContainerForm()).toEqual({ image: '' });
  });

  it('is blank when the box holds nothing but whitespace', () => {
    expect(containerFormBlank({ image: '' })).toBe(true);
    expect(containerFormBlank({ image: '  \t' })).toBe(true);
    expect(containerFormBlank({ image: 'node:24' })).toBe(false);
  });

  it('checks the image trimmed, as the API does, and takes a blank box for clearing', () => {
    expect(containerFormProblem({ image: '' })).toBeNull();
    expect(containerFormProblem({ image: '   ' })).toBeNull();
    expect(containerFormProblem({ image: ' node:24 ' })).toBeNull();
    expect(containerFormProblem({ image: 'ghcr.io/org/tool:1.2' })).toBeNull();
    expect(containerFormProblem({ image: 'node 24' })).toBe(containerImageProblem('node 24'));
    expect(containerFormProblem({ image: ' -v ' })).toBe(containerImageProblem('-v'));
    expect(containerFormProblem({ image: '-v' })).toContain('不能以 - 开头');
    const long = 'a'.repeat(MAX_CONTAINER_IMAGE_LENGTH + 1);
    expect(containerFormProblem({ image: long })).toContain(`${MAX_CONTAINER_IMAGE_LENGTH}`);
  });

  it('says what is wrong in English with no Chinese left', () => {
    setLang('en');
    const problem = containerFormProblem({ image: 'node 24' });
    expect(problem).toMatch(/whitespace/);
    expect(problem).not.toMatch(CHINESE);
  });

  it('sends the image trimmed, or null to clear it', () => {
    expect(containerPatch({ image: ' node:24 ' })).toEqual({ container: { image: 'node:24' } });
    expect(containerPatch({ image: '' })).toEqual({ container: null });
    expect(containerPatch({ image: '  ' })).toEqual({ container: null });
  });

  it('sends nothing but the container, leaving the rest of the repo as it is', () => {
    expect(Object.keys(containerPatch({ image: 'node:24' }))).toEqual(['container']);
  });

  it('tells whether saving would change the image registered', () => {
    expect(containerFormChanged({ image: 'node:24' }, node)).toBe(false);
    expect(containerFormChanged({ image: ' node:24 ' }, node)).toBe(false);
    expect(containerFormChanged({ image: 'node:22' }, node)).toBe(true);
    expect(containerFormChanged({ image: '' }, node)).toBe(true);
    expect(containerFormChanged({ image: '' }, null)).toBe(false);
    expect(containerFormChanged({ image: ' ' }, null)).toBe(false);
    expect(containerFormChanged({ image: 'node:24' }, null)).toBe(true);
  });
});

describe('the suggested image', () => {
  const suggestion = { image: 'node:20', basis: '.nvmrc 写的是 20' };

  it('is put in the box when adopted', () => {
    expect(adoptContainerSuggestion(suggestion)).toEqual({ image: 'node:20' });
  });

  it('is adopted once the box holds it, trimmed', () => {
    expect(containerSuggestionAdopted({ image: 'node:20' }, suggestion)).toBe(true);
    expect(containerSuggestionAdopted({ image: ' node:20 ' }, suggestion)).toBe(true);
    expect(containerSuggestionAdopted({ image: 'node:24' }, suggestion)).toBe(false);
    expect(containerSuggestionAdopted({ image: '' }, suggestion)).toBe(false);
  });
});

describe('the runtime environment on the card', () => {
  it('shows the image registered, and that the commands run in its containers', () => {
    const summary = containerSummary(node);
    expect(summary.image).toBe('node:24');
    expect(summary.note).toBe(
      '准备命令、检查命令和服务都在这个镜像的容器里运行，本机要装好 docker',
    );
  });

  it("says the commands run in this machine's shell without an image", () => {
    const summary = containerSummary(null);
    expect(summary.image).toBeNull();
    expect(summary.note).toBe('没有登记镜像：命令和服务在本机的 shell 里运行');
  });

  it('offers to set an image, or to change the one registered', () => {
    expect(containerEditLabel(null)).toBe('设置');
    expect(containerEditLabel(node)).toBe('修改');
    setLang('en');
    expect(containerEditLabel(null)).toBe('Set');
    expect(containerEditLabel(node)).toBe('Change');
  });

  it('says it in English', () => {
    setLang('en');
    expect(containerSummary(node)).toEqual({
      image: 'node:24',
      note: 'The setup and verify commands and the service run in containers of this image; this machine needs docker',
    });
    expect(containerSummary(null).note).toBe(
      "No image registered: the commands and the service run in this machine's shell",
    );
  });
});

describe('warning before clearing the image', () => {
  it('warns only when a blank box would clear an image registered', () => {
    expect(containerClearWarning({ image: '' }, node)).toBe(
      '保存后清除镜像 node:24：命令和服务回到本机的 shell 里运行',
    );
    expect(containerClearWarning({ image: ' ' }, node)).not.toBeNull();
    expect(containerClearWarning({ image: '' }, null)).toBeNull();
    expect(containerClearWarning({ image: 'node:22' }, node)).toBeNull();
  });

  it('warns in English', () => {
    setLang('en');
    expect(containerClearWarning({ image: '' }, node)).toBe(
      "Saving clears the image node:24: the commands and the service go back to this machine's shell",
    );
  });
});

describe('the texts of the runtime environment form', () => {
  it('say what registering an image does and asks for', () => {
    const hint = containerHint();
    expect(hint).toContain('准备命令、检查命令和服务都在镜像的容器里运行');
    expect(hint).toContain('本机要装好 docker');
    expect(hint).toContain('服务要监听 0.0.0.0');
    expect(hint).toContain('留空保存就清除镜像');
  });

  it('say so in English too', () => {
    setLang('en');
    const hint = containerHint();
    expect(hint).toContain('the setup and verify commands and the service run in containers of it');
    expect(hint).toContain('this machine needs docker');
    expect(hint).toContain('the service must listen on 0.0.0.0');
    expect(hint).toContain('Saved blank, the image is cleared');
  });

  it('name the files looked for when detecting found none of them', () => {
    const note = containerNoSuggestionNote('main', []);
    expect(note).toContain('目标分支 main');
    for (const file of ['.devcontainer/devcontainer.json', '.nvmrc', '.tool-versions']) {
      expect(note).toContain(file);
    }
    expect(note).toContain('推不出镜像，没有建议；需要时自己填写。');
    setLang('en');
    expect(containerNoSuggestionNote('main', [])).toContain(
      'the target branch main suggest no image',
    );
  });

  // As the Master writes them, in its language; the note lists them as they are.
  const zhSkipped = [
    '`.nvmrc` 的 `lts/*` 推不出具体的 Node 版本',
    '`.devcontainer.json` 用 Dockerfile 构建镜像，没有 image 字段',
  ];
  const enSkipped = [
    "`.nvmrc`'s `lts/*` names no exact Node version",
    '`.devcontainer.json` builds its image from a Dockerfile and has no image field',
  ];

  it('give why the files read suggested no image', () => {
    expect(containerNoSuggestionNote('main', zhSkipped)).toBe(
      '读了目标分支 main 上提交的这些文件，没有建议：`.nvmrc` 的 `lts/*` 推不出具体的 Node 版本；`.devcontainer.json` 用 Dockerfile 构建镜像，没有 image 字段。需要时自己填写。',
    );
    // Only the reasons given: not the list of every file looked for.
    expect(containerNoSuggestionNote('dev', zhSkipped.slice(0, 1))).not.toContain(
      '.python-version',
    );
    setLang('en');
    expect(containerNoSuggestionNote('main', enSkipped)).toBe(
      "The files committed on the target branch main were read, but none suggests an image: `.nvmrc`'s `lts/*` names no exact Node version; `.devcontainer.json` builds its image from a Dockerfile and has no image field. Type one in if the project needs it.",
    );
  });

  describe('buttons', () => {
    const idle = { changed: false, problem: null, busy: false, trying: false };

    it('try the registered environment unchanged, where saving has nothing to do', () => {
      expect(containerSaveDisabled(idle)).toBe(true);
      expect(containerTryDisabled(idle)).toBe(false);
      expect(containerSaveTryLabel(idle.changed)).toBe('试运行');
    });

    it('save, and save and try, once changed', () => {
      const changed = { ...idle, changed: true };
      expect(containerSaveDisabled(changed)).toBe(false);
      expect(containerTryDisabled(changed)).toBe(false);
      expect(containerSaveTryLabel(changed.changed)).toBe('保存并试运行');
    });

    it('cannot try with a problem, while saving or while a trial is under way, changed or not', () => {
      for (const changed of [false, true]) {
        expect(containerTryDisabled({ ...idle, changed, problem: '镜像名不能含空白' })).toBe(true);
        expect(containerTryDisabled({ ...idle, changed, busy: true })).toBe(true);
        expect(containerTryDisabled({ ...idle, changed, trying: true })).toBe(true);
      }
    });

    it('cannot save with a problem or while saving, but can while a trial is under way', () => {
      const changed = { ...idle, changed: true };
      expect(containerSaveDisabled({ ...changed, problem: '镜像名不能含空白' })).toBe(true);
      expect(containerSaveDisabled({ ...changed, busy: true })).toBe(true);
      expect(containerSaveDisabled({ ...changed, trying: true })).toBe(false);
    });
  });

  const labels = () => [
    containerLabel(),
    containerFormTitle(),
    containerImageLabel(),
    containerSuggestionLead(),
    containerSuggestionAdoptedNote(),
    containerSaveLabel(false),
    containerSaveLabel(true),
    containerSaveTryLabel(true),
    containerSaveTryLabel(false),
    containerTrialRunningNote(true),
    containerTrialRunningNote(false),
  ];

  it('have their labels in both languages', () => {
    expect(labels()).toEqual([
      '运行环境',
      '设置运行环境',
      '容器镜像',
      '按项目文件建议：',
      '输入框里已经是这条建议',
      '保存',
      '保存中…',
      '保存并试运行',
      '试运行',
      '试运行还没结束，等它跑完再保存并试运行，或者先只保存',
      '试运行还没结束，等它跑完再试运行',
    ]);
    setLang('en');
    expect(labels()).toEqual([
      'Runtime environment',
      'Set the runtime environment',
      'Container image',
      'Suggested by the project files: ',
      'The box holds it already',
      'Save',
      'Saving…',
      'Save and try',
      'Try',
      'A trial is still under way: wait for it to end to save and try, or only save for now',
      'A trial is still under way: wait for it to end to try again',
    ]);
  });

  it('leave no Chinese in English', () => {
    setLang('en');
    const texts = [
      ...labels(),
      containerHint(),
      containerSummary(node).note,
      containerSummary(null).note,
      containerEditLabel(null),
      containerEditLabel(node),
      containerNoSuggestionNote('main', []),
      containerNoSuggestionNote('main', enSkipped),
      containerClearWarning({ image: '' }, node) ?? '',
    ];
    expect(texts.join('\n')).not.toMatch(CHINESE);
  });
});
