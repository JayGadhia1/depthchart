// The Copy buttons beside the install command. The page works without this file: the
// buttons stay hidden, and the command is plain text that can be selected and copied.
(function () {
  'use strict';
  var COPIED_FOR_MS = 1600;

  // Where the clipboard cannot be written (a page served over plain http, or permission
  // refused), the command is selected instead, ready for the keyboard's copy.
  function select(node) {
    var range = document.createRange();
    range.selectNodeContents(node);
    var selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function setUp(button) {
    var command = button.parentNode.querySelector('code');
    var label = button.querySelector('[aria-live]');
    if (!command || !label) return;
    var timer = 0;
    var copied = function () {
      label.textContent = 'Copied';
      clearTimeout(timer);
      timer = setTimeout(function () {
        label.textContent = 'Copy';
      }, COPIED_FOR_MS);
    };
    var fallback = function () {
      select(command);
    };
    button.addEventListener('click', function () {
      var clipboard = navigator.clipboard;
      if (clipboard && typeof clipboard.writeText === 'function') clipboard.writeText(command.textContent).then(copied, fallback);
      else fallback();
    });
    button.hidden = false;
  }

  var buttons = document.querySelectorAll('button[data-copy]');
  for (var i = 0; i < buttons.length; i++) setUp(buttons[i]);
})();
