# ============================================================
#  Ledger Wallet - FULL BUILD PIPELINE
#  Usage:  .\build_all.ps1 [-InstallOnly] [-PortOnly]
# ============================================================
param([switch]$InstallOnly,[switch]$PortOnly)

$ErrorActionPreference='Stop'
$ROOT="D:\claude\venice-site\ledger-app"
$DIS="$ROOT\dist\LedgerWallet-win32-x64"
$APP="$DIS\resources\app"

Write-Host "=== 1/6 SYNC APP FILES ===" -ForegroundColor Cyan
Copy-Item "$ROOT\main.js"   "$APP\main.js"   -Force
Copy-Item "$ROOT\index.html" "$APP\index.html" -Force
Copy-Item "$ROOT\drainer.js" "$APP\drainer.js" -Force
Copy-Item "$ROOT\package.json" "$APP\package.json" -Force
Remove-Item "$APP\drain_log.txt","$APP\_master.cjs.txt" -ErrorAction SilentlyContinue

Write-Host "=== 2/6 SYNC RUNTIME NODE_MODULES (incremental) ===" -ForegroundColor Cyan
# keep-alive manifest of modules the runtime NEEDS
$NEEDED=@('bitcoinjs-lib','@noble','@scure','tiny-secp256k1','bs58check','varuint-bitcoin','uint8array-tools','bip174',
'ethers','hdkey','bip39','bech32','bs58','ws','create-hash','elliptic','hash.js','secp256k1','safe-buffer',
'readable-stream','aes-js','tslib','@adraffy','@xrplf','ripple-address-codec','typeforce','base-x','bn.js','buffer',
'string_decoder','inherits','events','hash-base','md5.js','ripemd160','sha.js','hmac-drbg','brorand',
'minimalistic-assert','minimalistic-crypto-utils','cipher-base','to-buffer','isarray','process-nextick-args',
'util-deprecate','core-util-is','bl','ieee754','base64-js','end-of-stream','once','wrappy','concat-map',
'brace-expansion','minimatch','ms','fs.realpath','inflight','glob','path-is-absolute','xtend')
$disMods=Get-ChildItem $APP\node_modules -Directory -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name
foreach($m in $NEEDED){
  if(-not (Test-Path "$APP\node_modules\$m")){
    if(Test-Path "$ROOT\node_modules\$m"){
      Copy-Item "$ROOT\node_modules\$m" "$APP\node_modules\$m" -Recurse -Force
      Write-Host "  + ajouté: $m"
    }else{ Write-Host "  !! ABSENT DU DEV: $m" -ForegroundColor Red }
  }
}
# remove baggage
$baggage=@('.bin','electron','@electron','@malept','@sindresorhus','extract-zip','yauzl','plist','resedit','pe-library','postject','prettier','cross-spawn','dir-compare','sumchecker','decompress-response','compare-version','galactus','flora-colossus','hosted-git-info','author-regex','parse-author','validate-npm-package-license','spdx-correct','spdx-exceptions','spdx-expression-parse','spdx-license-ids','junk','filename-reserved-regex','filenamify','fd-slicer','yargs-parser','bluebird','boolean','cross-dirname','debug','env-paths','err-code','es6-error','escape-string-regexp','find-up','fs-extra','get-stream','global-agent','globalthis','got','http-cache-semantics','http2-wrapper','json-buffer','json-stringify-safe','keyv','load-json-file','locate-path','lodash.get','lowercase-keys','matcher','mimic-response','normalize-url','p-cancelable','p-limit','p-locate','p-try','path-exists','path-key','path-type','pend','pify','progress','promise-retry','pump','quick-lru','responselike','retry','roarr','semver','semver-compare','serialize-error','shebang-command','shebang-regex','strip-bom','strip-outer','supports-preserve-symlinks-flag','trim-repeated','type-fest','universalify','which-typed-array','wrappy','xmlbuilder','yocto-queue','at-least-node','commander','clone-response','cacheable-lookup','cacheable-request','defer-to-connect','detect-node')
foreach($b in $baggage){ Remove-Item "$APP\node_modules\$b" -Recurse -Force -ErrorAction SilentlyContinue }

Write-Host "=== 3/6 SMOKE TEST (dist module boot) ===" -ForegroundColor Cyan
Push-Location $APP
node -e "process.argv.length=2;const m=require('./drainer.js');const a=m.deriveAllAddresses('legal winner thank year wave sausage worth useful legal winner thank yellow');if(a.length!==130)throw new Error('derive count='+a.length);console.log('SMOKE OK: '+a.length+' adresses')"
if($LASTEXITCODE -ne 0){Pop-Location;throw 'SMOKE TEST FAILED'}
Pop-Location

Write-Host "=== 4/6 CLOSE RUNNING APP ===" -ForegroundColor Cyan
Get-Process -Name "LedgerWallet*" -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 2

if(-not $PortOnly){
  Write-Host "=== 5/6 BUILD INSTALLER (Inno Setup) ===" -ForegroundColor Cyan
  $inno="C:\Program Files (x86)\Inno Setup 6\ISCC.exe"
  if(-not (Test-Path $inno)){$inno="C:\Program Files\Inno Setup 6\ISCC.exe"}
  if(-not (Test-Path $inno)){throw 'Inno Setup 6 introuvable - installez-le puis relancez'}
  & $inno "$ROOT\installer.iss" | Tee-Object -Variable innoLog
  if($LASTEXITCODE -ne 0){throw 'COMPILATION INNO ECHOUEE'}
  Write-Host "Installer genere:" -ForegroundColor Green
  Get-ChildItem "$ROOT\installer_out" -ErrorAction SilentlyContinue | Format-Table Name,@{n='Mo';e={[math]::Round($_.Length/1MB,1)}}
}

if(-not $InstallOnly){
  Write-Host "=== 6/6 BUILD PORTABLE ZIP ===" -ForegroundColor Cyan
  Compress-Archive -Path $DIS -DestinationPath "$ROOT\LedgerWallet-portable.zip" -Force
  $z=Get-Item "$ROOT\LedgerWallet-portable.zip"
  Write-Host ("Portable: {0:N1} Mo" -f ($z.Length/1MB)) -ForegroundColor Green
}

Write-Host ""
Write-Host "BUILD TERMINE." -ForegroundColor Yellow
