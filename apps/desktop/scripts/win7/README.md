# Windows 7 运行时覆盖层

这些脚本来自 [factfinding/dsh-win7](https://github.com/factfinding/dsh-win7) 的
`5d11507a43 Windows 7 adaptation for DeepSeek Harness 0.2.0-rc.2`，原样搬过来后只改了路径与
产物来源，逻辑一行没动。**改逻辑请先看上游**，否则下次同步会冲突。

## 为什么需要它们

Win7 上真正跑不起来的原因不是 Electron 版本，而是**原生二进制的导入表**：

- `sharp` 的 `libvips-42.dll` 导入了 `api-ms-win-core-synch-l1-2-0.dll` 与 `bcryptprimitives.dll`
  里的 `WaitOnAddress`/`WakeByAddressSingle`/`ProcessPrng`，这三个函数 Win7 没有；
- `sherpa-onnx` 的 `onnxruntime.dll`、LibreOffice Kit 0.2.3 的 `dsoffice.exe` 同样从
  Win8 才有的 API Set 名里导入；
- `@vscode/ripgrep` 的官方 `rg.exe` 与 `node-pty` 的 ConPTY 后端也都要 Win10。

所以覆盖层做三件事：**换掉这些原生文件**、**用 `dshw7`/`dsho`/`dshlo` 转发 DLL 把缺失的
API 补上**、**在 `manifest.json` 的 `pins` 里锁死版本**（`prepare-dsh.ts` 会把它写进运行时
项目的 pnpm overrides，装错版本就构建失败）。

## 文件

| 文件 | 作用 |
|---|---|
| `build-win7-overlay.ps1` | 总入口：生成 `files/` 与 `manifest.json` |
| `patch-imports.ps1` | 改写 PE 的导入表（把缺失的 DLL 名换成 shim 名） |
| `gen-forward-def.ps1` | 从一个 PE 的导入表生成 shim 的 `.def`（转发到真实 DLL） |
| `dump-imports.ps1` | 打印一个 PE 的静态导入与延迟导入，排查用 |
| `check-win7-rtm-imports.ps1` | 出包门禁：核对每个 exe/dll/node 的导入是否都在 Win7 SP1 + KB 范围内 |
| `check-imports-win7.ps1` | 同上，按目录批量 |
| `build-shim.cmd` | 编译 `shim/*.c`（需要 VS 的 `cl.exe`） |
| `build-win7-python-wheels.ps1` | 重打包 PyMuPDF 等 wheel（`fopen(...,"wb+x")` 在 Win7 UCRT 上会杀进程） |
| `api-forward.cmd` / `api-forward.mjs` | 本地起一个转发代理，调试外网依赖用 |
| `shim/dshw7.c` + `dshw7.def` | 补 `WaitOnAddress`/`WakeByAddress*`/`ProcessPrng`，其余转发到 `kernel32` |
| `shim/dsho.c` | onnxruntime 的兼容层 |
| `shim/dshlo.c` | LibreOffice Kit 的兼容层 |
| `shim/dshmu.c` | MuPDF 的兼容层 |
| `shim/libreoffice-kit-rm.js` | 只读文件的删除（Kit 的 `index.js` 里 `rm` 不认识只读位） |

## 我们的改动（与上游的差异）

1. **路径**：`$root` 指仓库根；`-Reference` 默认 `packages/bundle/web-app/node_modules`；
   `-Artifacts` 默认 `apps/desktop/.desktop-build/win7-artifacts`（原来都写死在 `out\` 下）。
2. **产物来源**：`-Artifacts` 里的文件默认从参考安装包（`factfinding/dsh-win7` 的 exe）里取，
   见 `.github/workflows/desktop-windows7.yml` 的 `Prepare the Windows 7 native overlay` 步骤。
   **shim 的 DLL 直接取参考包的**，不在这里编译 —— 编译需要 VS 工具链，而参考包的产物与
   上游逐字节一致，没必要重编。
3. **`build-shim.cmd` 保留**：要改 shim 的 C 代码时才用（`shim/*.c` 改了必须重编，并把产物
   放进 `-Artifacts`）。

## 怎么跑

```powershell
pwsh -File apps/desktop/scripts/win7/build-win7-overlay.ps1 `
  -Reference packages/bundle/web-app/node_modules `
  -Artifacts apps/desktop/.desktop-build/win7-artifacts `
  -Out apps/desktop/.desktop-build/win7-overlay
```

产物 `manifest.json` 交给 `prepare-dsh.ts`（`DSH_WIN7_RUNTIME_OVERLAY` 指向它）。

## 怎么跟上游同步

```bash
gh api repos/factfinding/dsh-win7/contents/scripts?ref=main      # 看有没有新脚本
git clone --depth 1 https://github.com/factfinding/dsh-win7 /tmp/dsh-win7
diff -ru /tmp/dsh-win7/scripts apps/desktop/scripts/win7 --exclude=README.md
```

上游改了逻辑就整份替换，**只保留本文件「我们的改动」里的三处路径差异**。
