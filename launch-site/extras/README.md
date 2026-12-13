# Extras

Optional files that go with the site. They are not part of the deploy and are never served.

- `onecompiler-snippet.html`: paste into OneCompiler (or any online HTML editor) and run it. It shows an
  **Entry password** box, signs in for you in the background, then opens your site in a frame. The
  password is never stored in the code. Edit the `SITE` line to your address.
- `launch-standalone.html`: one file you double-click on your computer. It opens your site in the page.
  Edit the `SITE` line (or leave it empty and it asks once).

Both need `CROSS_SITE_COOKIES` set to `1` on your Vercel project (see the main README). Fullscreen inside
them uses your whole screen, as long as the page that frames the site allows it.
