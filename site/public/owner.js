// Reads a one-tap token from the URL fragment, then removes it before any POST.
// Fragments are not sent to the server, not stored in request logs, and not
// included on Referer. The token travels in the form body.
(function () {
  var raw = location.hash;
  if (!raw || raw.length < 2) return;
  var token = raw.slice(1);
  try {
    token = decodeURIComponent(token);
  } catch (error) {
    // Keep the raw fragment if it is not percent-encoded.
  }
  history.replaceState(null, "", location.pathname);
  var form = document.createElement("form");
  form.method = "post";
  form.action = "/api/owner/session";
  var input = document.createElement("input");
  input.type = "hidden";
  input.name = "token";
  input.value = token;
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
})();
