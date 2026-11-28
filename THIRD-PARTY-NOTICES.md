# Third-party notices

Kode-S is licensed under the MIT License (see [LICENSE](LICENSE)). The MIT License covers Kode-S's own code only. The extension package also contains, or downloads, the following software under its own terms.

## Claude Agent SDK and the Claude runtime (Anthropic)

- `@anthropic-ai/claude-agent-sdk` is included in the extension package unmodified.
- The Claude runtime (`@anthropic-ai/claude-agent-sdk-<platform>`, the Claude Code binary) is **not** included. Kode-S downloads Anthropic's unmodified package from registry.npmjs.org the first time it is needed and checks it against the sha512 hash recorded when Kode-S was built.

© Anthropic PBC. All rights reserved. Use is subject to Anthropic's legal agreements: https://code.claude.com/docs/en/legal-and-compliance. You use Claude with your own Anthropic API key or cloud provider credentials, under your own agreement with Anthropic or the provider.

Kode-S is not affiliated with, or endorsed by, Anthropic. "Claude" is a trademark of Anthropic PBC.

## yaml 2.9.1 (ISC License)

Bundled into `dist/extension.js`.

```
Copyright Eemeli Aro <eemeli@gmail.com>

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
```
