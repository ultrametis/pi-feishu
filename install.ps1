# pi-feishu one-line installer for Windows
#
#   irm https://raw.githubusercontent.com/ultrametis/pi-feishu/main/install.ps1 | iex
#
# Environment variables:
#   PI_FEISHU_REF           Git ref to install (default: main; e.g. v0.0.1)
#   PI_FEISHU_PREFIX        Install directory (default: %LOCALAPPDATA%\Programs\pi-feishu)
#   PI_FEISHU_NODE_DIR      Portable Node.js directory (default: %LOCALAPPDATA%\pi-feishu\node)
#   PI_FEISHU_NODE_MIRROR   Node.js download mirror (default: https://nodejs.org/dist)
#   PI_FEISHU_NPM_REGISTRY  npm registry (default: npm config)
#   PI_FEISHU_TARBALL       Local path or URL of a source .tar.gz (instead of GitHub)
#   PI_FEISHU_NO_MODIFY_PATH=1  Do not edit user PATH

& {
  $ErrorActionPreference = 'Stop'
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  } catch { }
  $ProgressPreference = 'SilentlyContinue'

  function Write-PiFeishuStep([string]$Message) { Write-Host "==> $Message" -ForegroundColor Cyan }
  function Write-PiFeishuNote([string]$Message) { Write-Host "    $Message" -ForegroundColor DarkGray }

  function Get-PiFeishuEnv([string]$Name, [string]$Default) {
    $value = [Environment]::GetEnvironmentVariable($Name)
    if ([string]::IsNullOrWhiteSpace($value)) { return $Default }
    return $value
  }

  function Test-PiFeishuNode([string]$NodeExe) {
    if ([string]::IsNullOrWhiteSpace($NodeExe) -or -not (Test-Path -LiteralPath $NodeExe)) { return $false }
    try {
      & $NodeExe -e 'const [a,b,c]=process.versions.node.split(/\D+/).map(Number);process.exit(a>22||(a===22&&(b>19||(b===19&&c>=0)))?0:1)' | Out-Null
      return ($LASTEXITCODE -eq 0)
    } catch {
      return $false
    }
  }

  function Test-PiFeishuPathContains([string]$PathValue, [string]$Dir) {
    $target = $Dir.TrimEnd('\')
    if ([string]::IsNullOrWhiteSpace($PathValue)) { return $false }
    foreach ($entry in ($PathValue -split ';')) {
      if ($entry.Trim().Trim('"').TrimEnd('\') -ieq $target) { return $true }
    }
    return $false
  }

  function Add-PiFeishuUserPath([string]$Dir) {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ($null -eq $userPath) { $userPath = '' }
    if (Test-PiFeishuPathContains $userPath $Dir) { return $false }
    if ([string]::IsNullOrWhiteSpace($userPath)) {
      $newPath = $Dir
    } else {
      $newPath = $userPath.TrimEnd(';') + ';' + $Dir
    }
    [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
    return $true
  }

  function Get-PiFeishuFile([string]$Uri, [string]$Destination) {
    Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $Destination -TimeoutSec 600
  }

  $repo = Get-PiFeishuEnv 'PI_FEISHU_REPO' 'ultrametis/pi-feishu'
  $ref = Get-PiFeishuEnv 'PI_FEISHU_REF' 'main'
  $prefix = Get-PiFeishuEnv 'PI_FEISHU_PREFIX' (Join-Path $env:LOCALAPPDATA 'Programs\pi-feishu')
  $nodeRoot = Get-PiFeishuEnv 'PI_FEISHU_NODE_DIR' (Join-Path $env:LOCALAPPDATA 'pi-feishu\node')
  $nodeMirror = (Get-PiFeishuEnv 'PI_FEISHU_NODE_MIRROR' 'https://nodejs.org/dist').TrimEnd('/')
  $tarball = Get-PiFeishuEnv 'PI_FEISHU_TARBALL' ''
  $npmRegistry = Get-PiFeishuEnv 'PI_FEISHU_NPM_REGISTRY' ''
  $noModifyPath = ((Get-PiFeishuEnv 'PI_FEISHU_NO_MODIFY_PATH' '0') -eq '1')
  $minNode = '22.19.0'

  $prefix = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($prefix)
  $nodeRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($nodeRoot)

  $work = Join-Path ([IO.Path]::GetTempPath()) ('pi-feishu-install-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $work -Force | Out-Null

  try {
    Write-PiFeishuStep "检查 Node.js（需要 >= $minNode）"
    $nodeExe = $null
    $portableNodeDir = $null

    $nodeInfo = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $nodeInfo) { $nodeInfo = Get-Command node -ErrorAction SilentlyContinue }
    if ($nodeInfo -and (Test-PiFeishuNode $nodeInfo.Path)) {
      $nodeExe = $nodeInfo.Path
    } elseif ($nodeInfo) {
      Write-PiFeishuNote "检测到 Node.js 低于要求的 >= $minNode，将安装独立的 Node.js 22 LTS。"
    }

    if (-not $nodeExe -and (Test-Path -LiteralPath $nodeRoot)) {
      $candidates = Get-ChildItem -LiteralPath $nodeRoot -Directory -Filter 'v*' -ErrorAction SilentlyContinue | Sort-Object Name -Descending
      foreach ($candidateDir in $candidates) {
        $candidate = Join-Path $candidateDir.FullName 'node.exe'
        if (Test-PiFeishuNode $candidate) {
          $nodeExe = $candidate
          break
        }
      }
    }
    if ($nodeExe -and $nodeExe.StartsWith($nodeRoot, [StringComparison]::OrdinalIgnoreCase)) {
      $portableNodeDir = Split-Path $nodeExe -Parent
    }

    if (-not $nodeExe) {
      $archName = $env:PROCESSOR_ARCHITECTURE
      if ($archName -eq 'ARM64') {
        $arch = 'arm64'
      } elseif ($archName -eq 'AMD64') {
        $arch = 'x64'
      } else {
        throw "不支持的 CPU 架构：$archName（当前仅支持 x64 / arm64）。"
      }

      $version = $env:PI_FEISHU_NODE_VERSION
      if ([string]::IsNullOrWhiteSpace($version)) {
        try {
          $index = (Invoke-WebRequest -UseBasicParsing -Uri "$nodeMirror/index.json" -TimeoutSec 60).Content
          if ($index -match '"version"\s*:\s*"v(22\.\d+\.\d+)"') { $version = $Matches[1] }
        } catch { }
      }
      if ([string]::IsNullOrWhiteSpace($version)) { $version = $minNode }

      Write-PiFeishuStep "正在安装 Node.js v$version（独立目录，无需管理员权限）"
      $zipUrl = "$nodeMirror/v$version/node-v$version-win-$arch.zip"
      $zipPath = Join-Path $work 'node.zip'
      Get-PiFeishuFile $zipUrl $zipPath
      $extractDir = Join-Path $work 'node-extract'
      Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force
      $inner = Join-Path $extractDir "node-v$version-win-$arch"
      if (-not (Test-Path -LiteralPath $inner)) { throw "Node.js 压缩包结构异常：缺少 $inner" }

      $dest = Join-Path $nodeRoot "v$version"
      New-Item -ItemType Directory -Path $nodeRoot -Force | Out-Null
      if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }
      Move-Item -LiteralPath $inner -Destination $dest
      $nodeExe = Join-Path $dest 'node.exe'
      if (-not (Test-PiFeishuNode $nodeExe)) { throw 'Node.js 安装后无法运行。' }
      $portableNodeDir = $dest
    }

    $nodeDir = Split-Path $nodeExe -Parent
    if (-not (Test-PiFeishuPathContains $env:Path $nodeDir)) {
      $env:Path = "$nodeDir;$env:Path"
    }
    Write-PiFeishuNote "使用 Node.js $(& $nodeExe -v)（$nodeExe）"

    $npmCmd = Join-Path $nodeDir 'npm.cmd'
    if (-not (Test-Path -LiteralPath $npmCmd)) {
      $npmInfo = Get-Command npm.cmd -ErrorAction SilentlyContinue
      if ($npmInfo) { $npmCmd = $npmInfo.Path }
    }
    if ([string]::IsNullOrWhiteSpace($npmCmd) -or -not (Test-Path -LiteralPath $npmCmd)) {
      throw '未找到 npm，请确认 Node.js 安装完整。'
    }

    $registryArgs = @()
    if (-not [string]::IsNullOrWhiteSpace($npmRegistry)) {
      $registryArgs = @('--registry', $npmRegistry)
    }

    function Invoke-PiFeishuNpm([string[]]$Arguments) {
      & $npmCmd @Arguments
      if ($LASTEXITCODE -ne 0) {
        throw "npm $($Arguments -join ' ') 失败（退出码 $LASTEXITCODE）"
      }
    }

    $tarExe = (Get-Command tar.exe -ErrorAction SilentlyContinue).Path
    if ([string]::IsNullOrWhiteSpace($tarExe)) {
      throw '未找到 tar.exe（Windows 10 1803 及以上自带）。'
    }

    $archive = Join-Path $work 'src.tar.gz'
    if (-not [string]::IsNullOrWhiteSpace($tarball)) {
      if ($tarball -match '^https?://') {
        Write-PiFeishuStep "下载 pi-feishu（$tarball）"
        Get-PiFeishuFile $tarball $archive
      } elseif (Test-Path -LiteralPath $tarball) {
        Copy-Item -LiteralPath $tarball -Destination $archive
      } else {
        throw "找不到本地源码包：$tarball"
      }
    } else {
      Write-PiFeishuStep "下载 pi-feishu 源码（$repo@$ref）"
      Get-PiFeishuFile "https://codeload.github.com/$repo/tar.gz/$ref" $archive
    }

    $srcRoot = Join-Path $work 'src'
    New-Item -ItemType Directory -Path $srcRoot -Force | Out-Null
    & $tarExe -xzf $archive -C $srcRoot
    if ($LASTEXITCODE -ne 0) { throw '解压源码包失败。' }

    $pkgJson = Join-Path $srcRoot 'package.json'
    if (-not (Test-Path -LiteralPath $pkgJson)) {
      $top = Get-ChildItem -LiteralPath $srcRoot -Directory | Select-Object -First 1
      if (-not $top) { throw '源码包内容为空。' }
      $srcRoot = $top.FullName
      $pkgJson = Join-Path $srcRoot 'package.json'
      if (-not (Test-Path -LiteralPath $pkgJson)) { throw '源码包中未找到 package.json。' }
    }

    Push-Location -LiteralPath $srcRoot
    try {
      Write-PiFeishuStep '安装构建依赖并编译'
      Invoke-PiFeishuNpm (@('ci', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error') + $registryArgs)
      Invoke-PiFeishuNpm @('run', 'build')
      Invoke-PiFeishuNpm @('pack', '--silent')

      $tgz = Get-ChildItem -LiteralPath $srcRoot -Filter 'pi-feishu-*.tgz' | Sort-Object LastWriteTime | Select-Object -Last 1
      if (-not $tgz) { throw 'npm pack 未生成安装包。' }

      Write-PiFeishuStep "安装 pi-feishu 到 $prefix"
      Invoke-PiFeishuNpm (@('install', '-g', '--prefix', $prefix, '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error') + $registryArgs + @($tgz.FullName))
    } finally {
      Pop-Location
    }

    $cmdShim = Join-Path $prefix 'pi-feishu.cmd'
    if (-not (Test-Path -LiteralPath $cmdShim)) { throw "安装完成但未找到命令：$cmdShim" }

    $installedVersion = (& $cmdShim --version | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw 'pi-feishu 已安装但无法运行。' }

    $persistDirs = @()
    if ($portableNodeDir) { $persistDirs += $portableNodeDir }
    $persistDirs += $prefix

    $pathChanged = $false
    if (-not $noModifyPath) {
      foreach ($dir in $persistDirs) {
        if (Add-PiFeishuUserPath $dir) { $pathChanged = $true }
      }
    }
    foreach ($dir in $persistDirs) {
      if (-not (Test-PiFeishuPathContains $env:Path $dir)) {
        $env:Path = "$dir;$env:Path"
      }
    }

    Write-Host ''
    Write-Host "pi-feishu $installedVersion 安装完成" -ForegroundColor Green
    Write-Host "  命令：$cmdShim"
    if ($noModifyPath) {
      Write-Host "  请手动把以下目录加入 PATH：$($persistDirs -join ';')"
    } elseif ($pathChanged) {
      Write-Host '  已把安装目录加入用户 PATH，当前和以后新开的终端都可以直接运行 pi-feishu。'
    } else {
      Write-Host '  PATH 中已包含安装目录，可直接运行 pi-feishu。'
    }
    Write-Host ''
    Write-Host '下一步：'
    Write-Host '  pi-feishu setup --name "Pi 助手"'
    Write-Host '  pi-feishu start'
    if (-not (Get-Command pi -ErrorAction SilentlyContinue)) {
      Write-Host ''
      Write-Host '提示：未检测到 pi 命令。请先安装 Pi（https://pi.dev）并完成模型登录。'
    }
  } finally {
    if (Test-Path -LiteralPath $work) {
      Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}
