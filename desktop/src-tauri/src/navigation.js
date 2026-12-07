// App-only: keep Backspace editing, but never use it to navigate page history.
window.addEventListener('keydown', event => {
  if (event.key !== 'Backspace' || event.isComposing) return;
  const target = event.composedPath()[0];
  const editable = target instanceof HTMLElement && (
    target.isContentEditable ||
    (target instanceof HTMLTextAreaElement && !target.readOnly && !target.disabled) ||
    (target instanceof HTMLInputElement && !target.readOnly && !target.disabled &&
      !['button', 'checkbox', 'radio', 'submit', 'reset', 'image', 'file', 'range', 'color', 'hidden'].includes(target.type))
  );
  if (!editable) event.preventDefault();
}, true);
