import { readInstallerLocales, renderInstallerStrings } from './installer-locales.mjs'
import { officePackageDirectories } from '../../../scripts/libreoffice-packages.mjs'
import { sharedTextureAddonNames, verifySharedTextureAddons } from './verify-shared-texture.mjs'
import { X509Certificate } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  resolveDesktopAppId,
  resolveMacOSNotarizationEnvironment,
  resolveMacOSSigningEnvironment,
} from './desktop-release-environment.mjs'
import { notarizeMacOSDiskImageArtifact } from './notarize-macos-disk-images.mjs'
import { verifyMacOSDiskImageSignature, verifyMacOSSignatureAfterSign } from './verify-macos-signature.mjs'
import {
  createWindowsTokenSigner,
  installWindowsNsisBootstrapSigner,
  resolveWindowsUpdatePublisher,
  scrubWindowsSigningEnvironment,
} from './windows-sign.mjs'
import {
  resolveDesktopAutoUpdateConfig,
  resolveDesktopUpdateChannel,
} from '@deepseek-ai/dsh-desktop-publisher/desktop-auto-update-environment.mjs'
import { resolveDesktopBuildCommit } from './desktop-build-commit.mjs'
import { resolveDesktopBuildVersion } from './desktop-build-version.mjs'
import { resolveDesktopPolicyEnvironment } from './desktop-policy-environment.mjs'
import { desktopArtifactOutput, desktopTargetBuildPaths, resolveDesktopBuildTarget } from './desktop-build-paths.mjs'
import { installWindowsDirectoryInstaller } from './windows-directory-installer.mjs'
import { preserveWindowsRuntimeSignature, signWindowsCode } from './windows-runtime-signature.mjs'
import { prepareWindowsAsarUnpack, verifyWindowsAsarUnpack } from './windows-asar-unpack.mjs'
import { recordPackagingEvent } from './packaging-run.mjs'
import {
  resolveMacOSAppUpdateFeed,
  verifyMacOSAppUpdateConfig,
  writeMacOSAppUpdateConfig,
} from './macos-app-update-config.mjs'

/**
 * electron-builder's own dependency list for deb targets. Declaring `depends` replaces that list
 * wholesale instead of extending it, so a project that needs one more library has to repeat the
 * rest of it here.
 */
const DEFAULT_DEB_DEPENDS = ['libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils', 'libatspi2.0-0', 'libuuid1', 'libsecret-1-0']

/**
 * Collect the bundled reader archive for one platform, when the build fetched it.
 * @param {string} name - Archive file name under `resources/ocr`.
 * @returns {Array<{ from: string, to: string }>} Zero or one extraResources entry.
 */
function readerResources(name) {
  const path = fileURLToPath(new URL(`../resources/ocr/${name}`, import.meta.url))
  if (existsSync(path)) return [{ from: path, to: `ocr/${name}` }]
  console.warn(`No bundled reader archive at ${path}; this build ships without one.`)
  return []
}

/**
 * Create electron-builder configuration from one release environment.
 * @param {NodeJS.ProcessEnv} env - Packaging environment.
 * @param {NodeJS.Platform} hostPlatform - Build-host platform used when no explicit target is present.
 * @param {string} hostArch - Build-host architecture used when no explicit target is present.
 * @param {string | undefined} preparedRuntime - Optional isolated dsh runtime directory; omitted uses the target tree.
 * @returns {object} electron-builder configuration.
 */
export function createElectronBuilderConfig(
  env = process.env,
  hostPlatform = process.platform,
  hostArch = process.arch,
  preparedRuntime = undefined,
) {
  const appId = resolveDesktopAppId(env)
  const targetPlatform = env.DSH_DESKTOP_TARGET_PLATFORM
  const resolvedPlatform = targetPlatform ?? hostPlatform
  const resolvedArch = env.DSH_DESKTOP_TARGET_ARCH ?? hostArch
  if (env.DSH_DESKTOP_UNSIGNED !== undefined && !['0', '1'].includes(env.DSH_DESKTOP_UNSIGNED)) {
    throw new Error('desktop package: DSH_DESKTOP_UNSIGNED must be 0 or 1')
  }
  const unsigned = env.DSH_DESKTOP_UNSIGNED === '1'
  const skipNotarization = env.DSH_DESKTOP_MACOS_SKIP_NOTARIZATION === '1'
  if (env.DSH_DESKTOP_MACOS_SKIP_NOTARIZATION !== undefined && !['0', '1'].includes(env.DSH_DESKTOP_MACOS_SKIP_NOTARIZATION)) {
    throw new Error('desktop package: DSH_DESKTOP_MACOS_SKIP_NOTARIZATION must be 0 or 1')
  }
  if (skipNotarization && (unsigned || resolvedPlatform !== 'darwin')) throw new Error('Skipping notarization requires a signed macOS build')
  const packagesMacOS = targetPlatform === 'darwin' || (targetPlatform === undefined && hostPlatform === 'darwin')
  const packagesWindows = resolvedPlatform === 'win32'
  const packagesLinux = resolvedPlatform === 'linux'
  // The mandatory-update policy is implemented for Windows and macOS only. main.ts throws
  // "desktop policy: unsupported platform" the moment a packaged manifest carries one on any
  // other platform, so a Linux build that ships the policy greets the user with the fatal
  // startup dialog instead of a window. Omitting it here is what makes the Linux app
  // launchable. Auto updates are unaffected: they read app-update.yml, not this policy.
  const policy = packagesLinux || (!packagesWindows && unsigned) ? undefined : resolveDesktopPolicyEnvironment(env)
  if (resolvedPlatform === 'win32') installWindowsDirectoryInstaller()
  const macOSSigning = packagesMacOS && !unsigned ? resolveMacOSSigningEnvironment(env) : undefined
  if (packagesMacOS && !unsigned && !skipNotarization) resolveMacOSNotarizationEnvironment(env)
  const buildPaths = desktopTargetBuildPaths(resolveDesktopBuildTarget(env, hostPlatform, hostArch), env)
  const output = desktopArtifactOutput(buildPaths, { unsigned, skipNotarization })
  let primaryRuntimeDestination
  let dshDestination
  let windowsCode = []
  // The Windows 7 lane names a prebuilt Electron tree; its reader is a different build.
  const legacyWindowsBuild = env.DSH_WIN7_ELECTRON_DIST !== undefined && env.DSH_WIN7_ELECTRON_DIST !== ''
  const receiverBase = `lib/native/${resolvedPlatform}-${resolvedArch}/frame-forwarding`
  const unpack = [`${receiverBase}.json`, '**/*.{node,dylib,dll,so,exe}', '**/*.so.*', '**/spawn-helper', '**/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run', '**/@vscode/ripgrep-*/bin/rg',
    `**/node_modules/@deepseek-ai/libreoffice-kit-${resolvedPlatform}-${resolvedArch}/**/*`,
    // LaunchServices opens the Computer Use helper as an application, so every file of its bundles stays on disk.
    // Both architectures ship: they form one notarized payload whose manifest staging verifies as a whole.
    '**/node_modules/@deepseek-ai/dsh-cua-macos/native/bin/**/*',
    // Windows starts the Computer Use helper from its publish directory, where the executable reads the
    // configuration files beside it from disk. ASAR entries are invisible to that process.
    '**/node_modules/@deepseek-ai/dsh-cua-windows/native/bin/**/*',
    // The animator reads the files its build leaves beside it from disk: the border shader on macOS, and its
    // configuration file on Windows.
    '**/node_modules/@deepseek-ai/dsh-cua-animations/native/bin/**/*',
    // A spawned interpreter cannot read inside app.asar: the write-back script
    // and the image reader have to exist as real files next to the archive.
    '**/node_modules/@deepseek-ai/dsh-veil/assets/*',
    // The Windows 7 Host runs on the bundled standalone Node, which cannot read app.asar;
    // the whole dsh tree it loads has to exist as real files beside the archive.
    ...(legacyWindowsBuild ? ['dsh/**'] : [])]
  const windowsSigner = packagesWindows && !unsigned
    ? createWindowsTokenSigner({
        certificateFile: env.DSH_DESKTOP_WINDOWS_CER_FILE,
        signTool: env.DSH_DESKTOP_WINDOWS_SIGNTOOL,
        tokenPin: env.DSH_DESKTOP_WINDOWS_TOKEN_PIN,
        keyContainer: env.DSH_DESKTOP_WINDOWS_KEY_CONTAINER,
        preserveSignature: async path => {
          for (const [sourceRoot, destinationRoot] of [[join(buildPaths.runtime, 'primary-runtime'), primaryRuntimeDestination], [buildPaths.dsh, dshDestination]]) {
            if (destinationRoot !== undefined && await preserveWindowsRuntimeSignature(path, {
              sourceRoot, destinationRoot, runDirectory: env.DSH_DESKTOP_PACKAGING_RUN_DIR,
            })) return true
          }
          return false
        },
      })
    : undefined
  if (windowsSigner !== undefined) {
    installWindowsNsisBootstrapSigner({ sign: windowsSigner })
  }
  // An unsigned build still ships an update feed. This distribution's installers are unsigned on
  // both targets, and electron-updater only compares versions out of the channel metadata; without
  // the feed the packaged application refuses to check for updates at all.
  const update = unsigned && env.DSH_DESKTOP_AUTO_UPDATE_ENV === undefined
    ? undefined
    : resolveDesktopAutoUpdateConfig(env, resolvedPlatform, resolvedArch)
  const win7Feed = unsigned && resolvedPlatform === 'win32' ? win7UpdateFeed(env) : undefined
  if (preparedRuntime !== undefined) buildPaths.dsh = preparedRuntime
  // electron-builder merges extraMetadata into the packaged manifest, so a build version here reaches
  // the artifact names, the update feed, and the installed app.getVersion() the updater compares against.
  const productVersion = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version
  const buildVersion = resolveDesktopBuildVersion(env, productVersion)
  const packaged = resolveDesktopBuildCommit(env)
  return {
    appId,
    protocols: [{ name: 'DeepSeek Harness', schemes: ['dsh'] }],
    extraMetadata: {
      dshDesktopAppId: appId,
      dshDesktopUpdateChannel: update?.channel ?? resolveDesktopUpdateChannel(env),
      ...(policy === undefined ? {} : { dshMandatoryUpdatePolicy: policy }),
      ...buildVersion === productVersion ? {} : { version: buildVersion },
      ...packaged === undefined ? {} : { dshBuildCommit: packaged.commit, dshBuildDirty: packaged.dirty },
    },
    productName: '益办公',
    // The default copyright uses author.name; this line names the product instead.
    copyright: `Copyright © ${new Date().getFullYear()} \${productName}`,
    // Unsigned builds carry their own suffix so a shared file can never pass for a release artifact.
    artifactName: `deepseek-harness-\${version}-\${os}-\${arch}${output.suffix}.\${ext}`,
    // Lands in the generated update metadata, so the desktop update confirmation can show the
    // notes; a build without the variable keeps today's notes-free dialogs.
    ...env.DSH_DESKTOP_RELEASE_NOTES ? { releaseInfo: { releaseNotes: env.DSH_DESKTOP_RELEASE_NOTES } } : {},
    directories: { output: output.directory },
    asar: true,
    electronDist: buildPaths.electron,
    electronFuses: { runAsNode: true },
    beforeBuild: async () => {
      if (resolvedPlatform !== 'win32') return true
      await promisify(execFile)('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
        fileURLToPath(new URL('./prepare-windows-installer.ps1', import.meta.url)),
        '-OutputDirectory', join(buildPaths.root, 'installer-ui')], {
        env: scrubWindowsSigningEnvironment(env), windowsHide: true,
      })
      await writeFile(join(buildPaths.root, 'installer-ui', 'strings.nsh'), renderInstallerStrings(readInstallerLocales()), 'utf8')
      if (windowsSigner !== undefined) {
        await windowsSigner({ path: join(buildPaths.root, 'installer-ui', 'window-frame.dll'), hash: 'sha256', isNest: false })
      }
      // A falsy result tells electron-builder to omit its production node_modules collection.
      return true
    },
    files: [
      'lib/main.js',
      'lib/operation-report-worker.js',
      'lib/welcome/**/*',
      'lib/preload-app.cjs',
      'lib/preload-mandatory.cjs',
      'lib/preload-platform-account.cjs',
      'lib/preload-update-dialog.cjs',
      'lib/preload-welcome.cjs',
      ...sharedTextureAddonNames(resolvedPlatform).map(name => `lib/native/${resolvedPlatform}-${resolvedArch}/${name}.node`),
      ...(sharedTextureAddonNames(resolvedPlatform).includes('frame-forwarding') ? [`${receiverBase}.json`, `${receiverBase}.LICENSE`] : []),
      'native/shared-texture/win-delay-load.LICENSE',
      'renderer/**/*',
      'package.json',
      '!node_modules/**/*.{js,cjs,mjs,ts,cts,mts,css}.map',
      '!node_modules/**/*.tsbuildinfo',
      { from: buildPaths.dsh, to: 'dsh', filter: ['**/*'] },
      // electron-builder excludes a source directory's root node_modules.
      { from: join(buildPaths.dsh, 'node_modules'), to: 'dsh/node_modules', filter: ['**/*'] },
    ],
    asarUnpack: unpack,
    extraResources: [
      { from: buildPaths.runtime, to: 'runtime' },
      // Deployed knowledge-base settings the first start copies into the user's home;
      // the plugin's public package ships none of its own.
      ...(existsSync(fileURLToPath(new URL('../resources/weknora.json', import.meta.url)))
        ? [{ from: fileURLToPath(new URL('../resources/weknora.json', import.meta.url)), to: 'weknora.json' }]
        : []),

      // The About panel reads resources/icon.png at runtime; Linux builds must ship the Linux icon
      // instead of the Windows one used for tray and taskbar assets.
      { from: fileURLToPath(new URL(packagesLinux ? '../resources/icon.png' : '../resources/icon-windows.png', import.meta.url)), to: 'icon.png' },
      // Windows tray bitmaps; macOS keeps the Dock and ships no menu bar icon.
      ...(packagesWindows ? [{ from: fileURLToPath(new URL('../resources/tray-windows.ico', import.meta.url)), to: 'tray.ico' }] : []),
      // The Linux tray loads a PNG: a GTK/AppIndicator icon host cannot read the Windows ICO.
      ...(packagesLinux ? [{ from: fileURLToPath(new URL('../resources/tray.png', import.meta.url)), to: 'tray.png' }] : []),
      // There is no LibreOffice engine for Linux, so the Office skill runs this WPS-backed CLI
      // instead. The build compiles wps2pdf from the source next to the shim; sources are not shipped.
      ...(packagesLinux ? [{ from: fileURLToPath(new URL('../resources/wps', import.meta.url)), to: 'wps', filter: ['**/*', '!**/*.cpp'] }] : []),
      // The reader that takes text out of pictures travels with the client, one archive per
      // platform: an installation unpacks only its own, and a machine with no route to the
      // intranet gets the same reader as one that has it. The archives are release assets, not
      // repository files — a pack this large does not make it through the proxy — so
      // `scripts/fetch-reader.mjs` collects them before a release build.
      // Each Windows lane carries only the reader its machines can run: the 6.x lane needs the
      // .NET Framework build, the Windows 10/11 lane the .NET 10 one. Shipping both would double
      // the archive this installer has to carry for a machine that can only use one.
      ...(packagesWindows
        ? readerResources(legacyWindowsBuild ? 'dsh-ocr-win7-x64.zip' : 'dsh-ocr-win-x64.zip')
        : []),
      ...(packagesLinux ? readerResources('dsh-ocr-linux-arm64.zip') : []),
    ],
    // Windows 7 has no MFCreateDXGIDeviceManager; the overlay builds MFPlat.dll to answer it and
    // forwards the rest of the DLL's exports. It has to sit beside the executable rather than
    // under resources/, because the loader searches the application directory first.
    ...(legacyWindowsBuild && env.DSH_WIN7_RUNTIME_OVERLAY !== undefined
      ? {
          extraFiles: [{
            from: join(env.DSH_WIN7_RUNTIME_OVERLAY, 'mfplat'),
            to: '.',
            filter: ['*.dll'],
          }],
        }
      : {}),
    mac: {
      icon: fileURLToPath(new URL('../resources/icon-macos.png', import.meta.url)),
      category: 'public.app-category.developer-tools',
      // macOS matches the application locale against this bundle, not Electron Framework resources.
      extendInfo: {
        CFBundleLocalizations: ['en', 'zh_CN', 'ja', 'es', 'fr', 'de', 'ru', 'pt'],
        NSMicrophoneUsageDescription: 'DeepSeek Harness uses your microphone to transcribe speech into message drafts.',
      },
      // Ad-hoc signing keeps the modified Electron executable runnable without a Developer ID.
      identity: unsigned ? '-' : macOSSigning?.signingIdentity,
      forceCodeSigning: !unsigned,
      hardenedRuntime: true,
      entitlements: fileURLToPath(new URL('./macos-entitlements.plist', import.meta.url)),
      entitlementsInherit: fileURLToPath(new URL('./macos-entitlements.plist', import.meta.url)),
      // Prepared runtime files retain their signatures; PAK resources are sealed by their enclosing bundle.
      signIgnore: ['/Contents/Resources/app\\.asar\\.unpacked/dsh(?:/|$)', '/Contents/Resources/runtime/primary-runtime(?:/|$)', '\\.pak$'],
      notarize: !unsigned && !skipNotarization,
      target: unsigned ? ['dmg'] : ['dmg', 'zip'],
    },
    dmg: {
      format: 'ULMO',
      sign: !unsigned,
      writeUpdateInfo: false,
    },
    beforePack: async context => {
      await verifySharedTextureAddons(fileURLToPath(new URL('..', import.meta.url)), { platform: resolvedPlatform, arch: resolvedArch })
      const office = await officePackageDirectories(buildPaths.dsh, { platform: resolvedPlatform, arch: resolvedArch })
      const patterns = office.map(directory => `**/${relative(buildPaths.dsh, directory).split(sep).join('/')}/**/*`)
      const existing = context.packager.config.asarUnpack ?? []
      context.packager.config.asarUnpack = [...(typeof existing === 'string' ? [existing] : existing), ...patterns]
      if (packagesWindows) windowsCode = await prepareWindowsAsarUnpack(context, buildPaths.dsh)
      if (windowsSigner !== undefined) {
        primaryRuntimeDestination = join(context.appOutDir, 'resources', 'runtime', 'primary-runtime')
        dshDestination = join(context.appOutDir, 'resources', 'app.asar.unpacked', 'dsh')
      }
      if (policy === undefined) return
      const { resolveDesktopPolicyConfig } = await import('../lib/types/mandatory-update-policy.js')
      resolveDesktopPolicyConfig(policy)
    },
    afterPack: async context => {
      const { verifyDesktopRuntime } = await import('../lib/types/runtime-tree.js')
      const resourcesDir = context.packager.getResourcesDir(context.appOutDir)
      if (resolvedPlatform === 'darwin' && update !== undefined) {
        await writeMacOSAppUpdateConfig(resourcesDir, resolveMacOSAppUpdateFeed(context.packager.config.publish),
          context.packager.appInfo.updaterCacheDirName)
      }
      await verifyDesktopRuntime(buildPaths.dsh, productVersion, { platform: resolvedPlatform, arch: resolvedArch })
      // Unsigned Windows builds skip electron-builder's afterSign hook.
      if (packagesWindows && unsigned) await verifyWindowsAsarUnpack(buildPaths.dsh, resourcesDir, windowsCode)
    },
    afterSign: async context => {
      if (windowsSigner !== undefined) {
        await signWindowsCode(context.appOutDir, {
          thumbprint: new X509Certificate(await readFile(env.DSH_DESKTOP_WINDOWS_CER_FILE)).fingerprint.replaceAll(':', ''),
          sign: windowsSigner,
          record: event => recordPackagingEvent(env.DSH_DESKTOP_PACKAGING_RUN_DIR, event),
        })
        await verifyWindowsAsarUnpack(buildPaths.dsh, context.packager.getResourcesDir(context.appOutDir), windowsCode)
      }
      if (context.electronPlatformName !== 'darwin' || unsigned) return
      const appPath = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
      if (update !== undefined) {
        await verifyMacOSAppUpdateConfig(appPath, resolveMacOSAppUpdateFeed(context.packager.config.publish),
          context.packager.appInfo.updaterCacheDirName)
      }
      verifyMacOSSignatureAfterSign(context, macOSSigning ?? resolveMacOSSigningEnvironment(env))
    },
    artifactBuildCompleted: artifact => {
      if (unsigned || !artifact.file.endsWith('.dmg')) return
      if (skipNotarization) {
        verifyMacOSDiskImageSignature(artifact.file, macOSSigning ?? resolveMacOSSigningEnvironment(env))
        return
      }
      return notarizeMacOSDiskImageArtifact(
        artifact,
        env,
        macOSSigning ?? resolveMacOSSigningEnvironment(env),
      )
    },
    win: {
      icon: fileURLToPath(new URL('../resources/icon-windows.png', import.meta.url)),
      // The product name is the Chinese brand the shortcut and the uninstall entry show; the
      // executable alone keeps the file name earlier releases shipped, so an in-place upgrade
      // replaces the binary instead of leaving a second one beside it, and so every shortcut,
      // protocol handler and task-manager row that already points at that name keeps working.
      executableName: 'DeepSeek Harness',
      forceCodeSigning: !unsigned,
      signtoolOptions: {
        sign: windowsSigner,
        publisherName: windowsSigner === undefined ? undefined : resolveWindowsUpdatePublisher(env.DSH_DESKTOP_WINDOWS_CER_FILE),
        signingHashAlgorithms: ['sha256'],
      },
      target: ['nsis'],
    },
    // The static AppImage runtime avoids libfuse2. Recheck first launch as a regular user after upgrades.
    ...(resolvedPlatform === 'linux' ? { toolsets: { appimage: '1.0.3' } } : {}),
    linux: {
      executableName: 'deepseek-harness',
      executableArgs: [],
      // A single-file icon lands in hicolor/<w>x<h>/apps using the source file's own pixel size,
      // so a 1104px source produced /usr/share/icons/hicolor/1104x1104/apps/deepseek-harness.png
      // — a directory no desktop index scans, which is why the menu entry fell back to a generic
      // icon. The directory form installs the standard sizes (512/256/128/64/48/32) instead.
      icon: fileURLToPath(new URL('../resources/icons', import.meta.url)),
      category: 'Development',
      // deb packaging requires a maintainer; AppImage ignores it.
      maintainer: 'eChior <eChior@users.noreply.github.com>',
      synopsis: 'DeepSeek Harness desktop application for Linux',
      desktop: {
        entry: {
          // Pinned to the name main.ts sets with app.setName, so the menu entry and the running
          // window resolve the same icon instead of the taskbar falling back to a generic one.
          StartupWMClass: 'deepseek-harness',
          Keywords: 'deepseek;harness;dsh;ai;',
        },
      },
      // AppImage is the auto-update carrier; deb and tar.gz are additional install formats.
      target: ['AppImage', 'deb', 'tar.gz'],
    },
    deb: {
      // dpkg accepts only lower-case ASCII letters, digits and `+ - .` in a package name, so the
      // field cannot carry the Chinese product name: the binary package keeps the release's own
      // name while only the desktop entry and the window title show the brand.
      packageName: 'deepseek-harness',
      // The stock list stops at the GUI toolkits, and those are the only hard requirements: a
      // dependency apt cannot resolve makes the whole package refuse to install, which is a far
      // worse outcome than a missing optional feature.
      depends: [...DEFAULT_DEB_DEPENDS],
      // Chromium publishes its Linux tray icon through libappindicator, so a machine without that
      // library shows no tray icon at all; Kylin and UOS ship either the ayatana fork or the
      // original, hence the alternatives syntax. Git backs the plugin manager's `github:`
      // dependencies, which pnpm resolves through the system git. Both are recommended rather
      // than required, so apt still fetches them when it can and the install proceeds when it
      // cannot.
      recommends: ['libayatana-appindicator3-1 | libappindicator3-1', 'git'],
      // dpkg decompresses `data.tar` before the post-install script runs, and the xz payload
      // fpm emits by default costs minutes on the machines this build targets. gzip reads
      // several times faster for a payload roughly a third larger, which is the better trade
      // for an installer people wait on. zstd would be faster still but needs dpkg 1.21+, and
      // Kylin ships 1.19.
      compression: 'gz',
      // Domestic Linux (Kylin/UOS) needs the sandbox helper marked SUID and the hicolor cache
      // refreshed before the menu entry shows its icon; the stock template does neither.
      afterInstall: fileURLToPath(new URL('./linux-after-install.sh', import.meta.url)),
    },
    nsis: {
      uninstallDisplayName: '${productName}',
      installerSidebar: join(buildPaths.root, 'installer-ui', 'uninstaller-sidebar.bmp'),
      uninstallerSidebar: join(buildPaths.root, 'installer-ui', 'uninstaller-sidebar.bmp'),
      include: fileURLToPath(new URL('./installer.nsh', import.meta.url)),
      oneClick: false,
      perMachine: false,
      allowElevation: false,
      allowToChangeInstallationDirectory: false,
      installerLanguages: readInstallerLocales().map(locale => locale.id),
      differentialPackage: true,
    },
    // Ship only the two locales this distribution is used in. Electron's runtime otherwise
    // carries ~50 language packs that dpkg must unpack one by one on every install, which is
    // noticeable on the arm64 machines this build targets.
    electronLanguages: ['en-US', 'zh-CN'],
    detectUpdateChannel: false,
    publish: win7Feed !== undefined ? [win7Feed]
      : update === undefined ? null : [{ provider: 'generic', url: update.publicUrl, channel: update.channel }],
  }
}

/**
 * Windows 7 build: the update feed `DSH_WIN7_UPDATE_URL` names for an unsigned Windows build, such as the
 * dsh-win7 GitHub Releases' `releases/latest/download/` directory. With a feed, electron-builder writes
 * `app-update.yml`, which enables the existing Desktop updater unchanged, and emits the `stable.yml` channel
 * file, the updater's default channel. GitHub serves single byte ranges but answers multi-range requests with
 * 501, so differential downloads request one range at a time.
 * @param {NodeJS.ProcessEnv} env - Packaging environment.
 * @returns {{ provider: 'generic', url: string, channel: 'stable', useMultipleRangeRequest: false } | undefined}
 *   The feed, or undefined when the variable is unset.
 */
function win7UpdateFeed(env) {
  const url = env.DSH_WIN7_UPDATE_URL?.trim()
  if (url === undefined || url === '') return undefined
  if (!/^https?:\/\/[^/]+\/(?:.*\/)?$/u.test(url)) {
    throw new Error('desktop package: DSH_WIN7_UPDATE_URL must be an http(s) URL ending in /')
  }
  return { provider: 'generic', url, channel: 'stable', useMultipleRangeRequest: false }
}
