#!/usr/bin/env node
'use strict';
// node scripts/package.js -> dist/<name>-<version>.vsix
// Builds the VSIX with the system `zip`, without downloading @vscode/vsce: a VSIX is a zip holding
// [Content_Types].xml, extension.vsixmanifest and the extension under extension/. Only the files the
// extension needs at run time are included (no tests, scripts or git data). Prints the SHA-256 of the result.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const INCLUDE = ['package.json', 'extension.js', 'readme.md', 'changelog.md', 'LICENSE.txt', 'lib', 'hook', 'media'];
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// The store page's links, as @vscode/vsce writes them.
const repo = pkg.repository && (pkg.repository.url || pkg.repository);
const linkProps = [
  ['Microsoft.VisualStudio.Services.Links.Source', repo],
  ['Microsoft.VisualStudio.Services.Links.Getstarted', repo],
  ['Microsoft.VisualStudio.Services.Links.GitHub', repo],
  ['Microsoft.VisualStudio.Services.Links.Support', pkg.bugs && pkg.bugs.url],
  ['Microsoft.VisualStudio.Services.Links.Learn', pkg.homepage],
  ['Microsoft.VisualStudio.Services.Branding.Color', pkg.galleryBanner && pkg.galleryBanner.color],
  ['Microsoft.VisualStudio.Services.Branding.Theme', pkg.galleryBanner && pkg.galleryBanner.theme],
];
const links = linkProps.filter(([, v]) => v).map(([id, v]) => `\n      <Property Id="${id}" Value="${esc(v)}" />`).join('');

const manifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${esc(pkg.name)}" Version="${esc(pkg.version)}" Publisher="${esc(pkg.publisher)}" />
    <DisplayName>${esc(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${esc(pkg.description)}</Description>
    <Tags>${esc((pkg.keywords || []).join(','))}</Tags>
    <Categories>${esc((pkg.categories || []).join(','))}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${esc(pkg.engines.vscode)}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="${esc((pkg.extensionKind || ['workspace']).join(','))}" />
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.EnabledApiProposals" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExecutesCode" Value="true" />
      <Property Id="Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown" Value="true" />
      <Property Id="Microsoft.VisualStudio.Services.Content.Pricing" Value="Free"/>${links}
    </Properties>
    <License>extension/LICENSE.txt</License>
    <Icon>extension/${esc(pkg.icon)}</Icon>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/readme.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/changelog.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/${esc(pkg.icon)}" Addressable="true" />
  </Assets>
</PackageManifest>
`;
const types = '<?xml version="1.0" encoding="utf-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
  + [['.js', 'application/javascript'], ['.json', 'application/json'], ['.md', 'text/markdown'], ['.png', 'image/png'],
    ['.svg', 'image/svg+xml'], ['.txt', 'text/plain'], ['.vsixmanifest', 'text/xml']]
    .map(([e, t]) => `<Default Extension="${e}" ContentType="${t}"/>`).join('') + '</Types>\n';

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'vsix-'));
try {
  fs.mkdirSync(path.join(stage, 'extension'));
  for (const f of INCLUDE) fs.cpSync(path.join(root, f), path.join(stage, 'extension', f), { recursive: true });
  fs.writeFileSync(path.join(stage, 'extension.vsixmanifest'), manifest);
  fs.writeFileSync(path.join(stage, '[Content_Types].xml'), types);
  const dist = path.join(root, 'dist');
  fs.mkdirSync(dist, { recursive: true });
  const out = path.join(dist, `${pkg.name}-${pkg.version}.vsix`);
  fs.rmSync(out, { force: true });
  execFileSync('zip', ['-q', '-r', '-X', out, '[Content_Types].xml', 'extension.vsixmanifest', 'extension'], { cwd: stage });
  const sha = crypto.createHash('sha256').update(fs.readFileSync(out)).digest('hex');
  console.log(`${path.relative(root, out)}  ${fs.statSync(out).size} bytes\nsha256 ${sha}`);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
