// Runs in the extension's isolated main-frame content script. It never enters
// another extension's frame and does not evaluate caller-supplied JavaScript.
globalThis.createLocalCodexPageControl = () => {
  let generation = 0;
  const injected = () => {
    globalThis.__localCodexInstallPageRuntime();
    return globalThis.__localCodexPlaywrightInjected;
  };
  const find = (locator) => {
    const runtime = injected();
    return runtime.querySelector(runtime.parseSelector(locator), document, true);
  };
  const waitFor = async (predicate, timeoutMs) => {
    const startedGeneration = generation;
    const deadline = Date.now() + timeoutMs;
    do {
      if (generation !== startedGeneration) throw new Error('Page control was released; pending action cancelled.');
      const result = predicate();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    throw new Error(`Page control target did not become ready within ${timeoutMs}ms.`);
  };
  const target = async (params, editable = false) => waitFor(() => {
    const element = params.locator ? find(params.locator)
      : Number.isFinite(params.x) && Number.isFinite(params.y) ? document.elementFromPoint(params.x, params.y)
      : document.activeElement;
    if (!element) return false;
    const runtime = injected();
    if (!runtime.elementState(element, 'visible').matches) return false;
    if (element.disabled || element.getAttribute('aria-disabled') === 'true') return false;
    if (editable && !runtime.elementState(element, 'editable').matches) return false;
    if (['click', 'dblclick', 'check'].includes(params.action) && !params.force) {
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const rect = element.getBoundingClientRect();
      const root = element.getRootNode();
      const hit = (typeof root.elementFromPoint === 'function' ? root : document)
        .elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      if (!hit || (hit !== element && !element.contains(hit))) return false;
    }
    return element;
  }, params.timeoutMs);
  const fill = (element, text) => {
    element.focus();
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, 'value').set;
      setter.call(element, text);
    } else if (element.isContentEditable) {
      throw new Error('Rich text requires a structured text action.');
    } else {
      throw new Error('Page control target is not editable.');
    }
    element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const click = (element, params) => {
    if (params.button && params.button !== 'left') throw new Error('Page control supports left clicks only.');
    if (params.modifiers?.length) throw new Error('Modified clicks require Chrome debugger access.');
    element.scrollIntoView({ block: 'center', inline: 'center' });
    element.focus();
    const rect = element.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, composed: true,
      clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2, button: 0,
      pointerType: 'mouse', pointerId: 1, isPrimary: true };
    for (const name of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
      const eventInit = { ...init, buttons: name.endsWith('down') ? 1 : 0 };
      element.dispatchEvent(name.startsWith('pointer') ? new PointerEvent(name, eventInit) : new MouseEvent(name, eventInit));
    }
    element.click();
  };
  const action = async (params) => {
    if (params.action === 'wait') {
      await waitFor(() => (!params.locator || (() => {
        const element = find(params.locator);
        return element && injected().elementState(element, 'visible').matches;
      })()) &&
        (!params.waitForText || document.body?.innerText.includes(params.waitForText)) &&
        (!params.waitForUrlIncludes || location.href.includes(params.waitForUrlIncludes)), params.timeoutMs);
      return;
    }
    if (params.action === 'scroll') {
      const element = params.locator ? await target(params) : window;
      element.scrollBy({ left: params.deltaX ?? 0, top: params.deltaY ?? 600, behavior: 'instant' });
      return;
    }
    const element = await target(params, params.action === 'type');
    switch (params.action) {
      case 'click': click(element, params); return;
      case 'dblclick':
        click(element, params);
        click(element, params);
        element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }));
        return;
      case 'type':
        if (element.isContentEditable) {
          element.focus();
          const selection = document.getSelection();
          if (params.clear !== false || !selection?.rangeCount ||
            !element.contains(selection.anchorNode) || !element.contains(selection.focusNode)) {
            const range = document.createRange();
            range.selectNodeContents(element);
            if (params.clear === false) range.collapse(false);
            selection?.removeAllRanges();
            selection?.addRange(range);
          }
          if (params.text.length > 0 && !document.execCommand('insertText', false, params.text)) {
            throw new Error('Page control could not insert rich text.');
          }
          if (!params.text.length && params.clear !== false) document.execCommand('delete', false);
          element.dispatchEvent(new Event('change', { bubbles: true }));
        } else fill(element, (params.clear === false ? element.value ?? '' : '') + params.text);
        return;
      case 'check': {
        const checked = () => {
          const current = params.locator ? find(params.locator) : element;
          if (current instanceof HTMLInputElement && ['checkbox', 'radio'].includes(current.type)) return current.checked;
          if (current && ['checkbox', 'radio', 'switch'].includes(current.getAttribute('role'))) return current.getAttribute('aria-checked') === 'true';
          throw new Error('Page control check requires a checkbox, radio, or switch.');
        };
        if (checked() !== params.checked) click(element, params);
        await waitFor(() => checked() === params.checked, params.timeoutMs);
        return;
      }
      case 'select': {
        if (!(element instanceof HTMLSelectElement)) throw new Error('Page control select requires a select element.');
        const values = new Set(params.values);
        if (!element.multiple && values.size !== 1) throw new Error('This select accepts only one value.');
        if ([...values].some(value => ![...element.options].some(option => option.value === value && !option.disabled && !option.parentElement?.disabled))) {
          throw new Error('Page control select option is missing or disabled.');
        }
        for (const option of element.options) option.selected = values.has(option.value);
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }
      case 'hover':
        for (const name of ['pointerover', 'pointerenter', 'pointermove']) {
          element.dispatchEvent(new PointerEvent(name, { bubbles: name !== 'pointerenter', pointerType: 'mouse' }));
        }
        element.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        element.dispatchEvent(new MouseEvent('mouseenter'));
        return;
      case 'press': {
        element.focus();
        if (params.modifiers?.some(modifier => modifier !== 'Shift')) {
          throw new Error('Modified keyboard shortcuts require Chrome debugger access on this page.');
        }
        const key = params.key === 'Space' ? ' ' : params.key;
        const caretKeys = ['Home', 'End', 'ArrowLeft', 'ArrowRight'];
        const textControl = (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) && element.selectionStart !== null;
        if ((element instanceof HTMLInputElement && !textControl &&
          !['button', 'submit', 'reset', 'checkbox', 'radio'].includes(element.type) &&
          (key.length === 1 || ['Enter', 'Backspace', 'Delete'].includes(key))) ||
          (element instanceof HTMLSelectElement && (key.length === 1 || key === 'Enter'))) {
          throw new Error('This native control key requires Chrome debugger access. Use a structured form action.');
        }
        if ([...caretKeys, 'ArrowUp', 'ArrowDown'].includes(key) &&
          !(element instanceof HTMLSelectElement) && !(textControl && caretKeys.includes(key))) {
          throw new Error('This native keyboard navigation requires Chrome debugger access.');
        }
        if (element.isContentEditable && (key.length === 1 || ['Enter', 'Backspace', 'Delete'].includes(key))) {
          throw new Error('Rich-text key editing requires Chrome debugger access. Use a structured text action.');
        }
        if ((caretKeys.includes(key) || ['ArrowUp', 'ArrowDown'].includes(key)) &&
          element.isContentEditable) throw new Error('Caret navigation in rich text requires Chrome debugger access.');
        if (element instanceof HTMLTextAreaElement && ['ArrowUp', 'ArrowDown'].includes(key)) {
          throw new Error('Vertical textarea caret navigation requires Chrome debugger access.');
        }
        if (element instanceof HTMLSelectElement && element.multiple && [...caretKeys, 'ArrowUp', 'ArrowDown'].includes(key)) {
          throw new Error('Native multi-select keyboard navigation requires Chrome debugger access.');
        }
        if (key.length !== 1 && ![...caretKeys, 'ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape', 'Backspace', 'Delete'].includes(key)) {
          throw new Error(`${key} requires Chrome debugger access on this page.`);
        }
        const init = { key, shiftKey: params.modifiers?.includes('Shift') ?? false, bubbles: true, cancelable: true, composed: true };
        const accepted = element.dispatchEvent(new KeyboardEvent('keydown', init));
        if (accepted && element instanceof HTMLSelectElement && [...caretKeys, 'ArrowUp', 'ArrowDown'].includes(key)) {
          const options = [...element.options].filter(option => !option.disabled && !option.parentElement?.disabled);
          const current = options.findIndex(option => option.selected);
          const next = key === 'Home' ? 0 : key === 'End' ? options.length - 1
            : Math.max(0, Math.min(options.length - 1, current + (['ArrowLeft', 'ArrowUp'].includes(key) ? -1 : 1)));
          if (options[next] && !options[next].selected) {
            options[next].selected = true;
            element.dispatchEvent(new Event('input', { bubbles: true }));
            element.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }
        if (accepted && (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) &&
          element.selectionStart !== null && caretKeys.includes(key)) {
          const start = element.selectionStart;
          const end = element.selectionEnd;
          const backwards = element.selectionDirection === 'backward';
          const focus = backwards ? start : end;
          const anchor = backwards ? end : start;
          let next = key === 'Home' ? (element instanceof HTMLTextAreaElement && focus > 0 ? element.value.lastIndexOf('\n', focus - 1) + 1 : 0)
            : key === 'End' ? (element instanceof HTMLTextAreaElement ? element.value.indexOf('\n', focus) : element.value.length)
            : key === 'ArrowLeft' ? (init.shiftKey || start === end ? focus - 1 : start)
            : (init.shiftKey || start === end ? focus + 1 : end);
          if (key === 'End' && next < 0) next = element.value.length;
          next = Math.max(0, Math.min(element.value.length, next));
          if (init.shiftKey) element.setSelectionRange(Math.min(anchor, next), Math.max(anchor, next), next < anchor ? 'backward' : 'forward');
          else element.setSelectionRange(next, next);
        }
        if (accepted && (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) &&
          element.selectionStart !== null && !element.readOnly &&
          (key.length === 1 || key === 'Backspace' || key === 'Delete')) {
          let start = element.selectionStart;
          let end = element.selectionEnd;
          if (start === end && key === 'Backspace') start = Math.max(0, start - 1);
          if (start === end && key === 'Delete') end = Math.min(element.value.length, end + 1);
          const insertion = key.length === 1 ? key : '';
          fill(element, element.value.slice(0, start) + insertion + element.value.slice(end));
          element.setSelectionRange(start + insertion.length, start + insertion.length);
        }
        if (accepted && key === 'Tab') {
          const controls = [...document.querySelectorAll('a[href],button,input,select,textarea,[tabindex],[contenteditable="true"]')]
            .filter(control => control.tabIndex >= 0 && !control.disabled && injected().elementState(control, 'visible').matches);
          const index = controls.indexOf(element);
          controls[(index + (init.shiftKey ? -1 : 1) + controls.length) % controls.length]?.focus();
        }
        if (accepted && key === 'Enter') {
          if (element instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(element.type)) click(element, params);
          else if (element instanceof HTMLInputElement && element.form) {
            const form = element.form;
            const submitter = [...document.querySelectorAll('button,input')].find(control =>
              control.form === form && ['submit', 'image'].includes(control.type));
            if (submitter) {
              if (!submitter.matches(':disabled')) submitter.click();
            } else {
              const blockingInputs = [...form.elements].filter(control => control instanceof HTMLInputElement &&
                ['text', 'search', 'url', 'tel', 'email', 'password', 'date', 'month', 'week', 'time', 'datetime-local', 'number'].includes(control.type));
              if (blockingInputs.length <= 1) form.requestSubmit();
            }
          }
          else if (element instanceof HTMLTextAreaElement && !element.readOnly) {
            const start = element.selectionStart;
            fill(element, element.value.slice(0, start) + '\n' + element.value.slice(element.selectionEnd));
            element.setSelectionRange(start + 1, start + 1);
          }
          else if (element instanceof HTMLButtonElement || element instanceof HTMLAnchorElement) click(element, params);
        } else if (accepted && key === 'Escape') {
          const modals = [...document.querySelectorAll('dialog:modal')];
          const modal = document.activeElement?.closest('dialog:modal') ?? (modals.length === 1 ? modals[0] : undefined);
          if (modals.length > 1 && !modal) throw new Error('Cannot determine the active native dialog.');
          if (modal) {
            if (typeof modal.requestClose !== 'function') throw new Error('Native dialog dismissal requires Chrome debugger access.');
            modal.requestClose();
          }
        } else if (accepted && key === ' ') {
          if (element instanceof HTMLButtonElement || (element instanceof HTMLInputElement && ['button', 'submit', 'reset', 'checkbox', 'radio'].includes(element.type))) click(element, params);
          else if (element === document.body || element === document.documentElement) window.scrollBy(0, innerHeight * 0.9 * (init.shiftKey ? -1 : 1));
        }
        element.dispatchEvent(new KeyboardEvent('keyup', init));
        return;
      }
      default: throw new Error(`${params.action} requires Chrome debugger access on this page.`);
    }
  };
  const run = async (command, params) => {
    if (command === 'cancel') { generation++; return {}; }
    if (command === 'identity') return { url: location.href, title: document.title, readyState: document.readyState };
    if (command === 'snapshot') return globalThis.__localCodexPageSnapshot();
    if (command === 'action') { await action(params); return {}; }
    if (command === 'upload') {
      const input = params.locator ? find(params.locator) : null;
      if (!(input instanceof HTMLInputElement) || input.type !== 'file') {
        throw new Error('On a debugger-restricted page, upload requires the actual file input, not a chooser button.');
      }
      if (input.webkitdirectory) throw new Error('Folder upload requires Chrome debugger access on this page.');
      if (!input.multiple && params.files.length > 1) throw new Error('The file input accepts only one file.');
      const transfer = new DataTransfer();
      for (const file of params.files) {
        const bytes = Uint8Array.from(atob(file.data), character => character.charCodeAt(0));
        transfer.items.add(new File([bytes], file.name, { type: file.type ?? '', lastModified: file.lastModified }));
      }
      input.files = transfer.files;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return {};
    }
    throw new Error(`Unknown page control command: ${command}`);
  };
  run.cancel = () => { generation++; };
  return run;
};
