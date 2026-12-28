/*
 * Hands the OAuth result from the page's query string to the app.
 *
 * External rather than inline so the site can keep a Content-Security-Policy
 * with no 'unsafe-inline' — see the /oauth/* header block in netlify.toml,
 * which keeps connect-src 'none' so this page provably cannot send the code
 * anywhere. It reads the URL and navigates; that is all it can do.
 */
(function () {
  var here = new URL(window.location.href);
  var status = document.getElementById('status');
  var manual = document.getElementById('manual');
  var open = document.getElementById('open');

  var error = here.searchParams.get('error');
  var code = here.searchParams.get('code');
  var state = here.searchParams.get('state');

  if (error) {
    // Buffer says what went wrong; showing it beats a blank page. It is put in
    // as text, never as markup.
    status.textContent = 'Buffer declined: ' + error + '. You can close this tab.';
    return;
  }

  if (!code || !state) {
    status.textContent = 'This link is missing its result. Try connecting again from the app.';
    return;
  }

  // Rebuild rather than forward the whole query string, so only the two values
  // the app needs travel on, and anything else Buffer appended stays here.
  var target = new URL('freeradicals://oauth/buffer');
  target.searchParams.set('code', code);
  target.searchParams.set('state', state);

  open.href = target.toString();

  // A custom scheme either opens the app or does nothing, and the page cannot
  // tell which. So: try it, then offer the button regardless. A dead automatic
  // redirect with no visible way forward is the worst version of this page.
  window.location.href = target.toString();

  setTimeout(function () {
    status.textContent = 'If the app did not open, use the button below.';
    manual.hidden = false;
  }, 1200);
}());
