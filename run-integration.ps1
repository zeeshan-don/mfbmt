param([Parameter(Mandatory=$true)][string]$Label,[string[]]$Tests,[int]$Port=55941,[switch]$ResponsesMixedLoad)
$ErrorActionPreference='Stop'
$root=$PSScriptRoot
Set-Location -LiteralPath $root
if($Label -notmatch '^[a-z0-9-]{2,40}$'){throw 'invalid label'}
$r=Join-Path $root ('.overnight-'+$Label)
if(Test-Path -LiteralPath $r){throw 'receipt path exists'}
[void](New-Item -ItemType Directory -Path $r)
$pg='C:\Program Files\PostgreSQL\16\bin'
$data=Join-Path $r 'cluster';$pw=[guid]::NewGuid().ToString('N');$file=Join-Path $r 'local-fixture.pass'
[IO.File]::WriteAllText($file,$pw)
if([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains $Port){throw "dedicated test port busy"}
$env:Path="$pg;$env:Path";$env:npm_config_offline='true';$env:CHECKPOINT_DISABLE='1'
if($ResponsesMixedLoad){$env:ARGUS_RESPONSES_MIXED_LOAD='1'}
$env:DATABASE_URL="postgresql://postgres:${pw}@127.0.0.1:${Port}/mfbmt_test?schema=public";$env:TEST_DATABASE_URL=$env:DATABASE_URL
$env:PGPASSWORD=$pw;$env:NODE_ENV='test';$env:CI='1';$env:ARGUS_TRANSPORT='recording';$env:AI_PROVIDER='none';$env:WEB_SEARCH_PROVIDER='none';$env:OPENAI_API_KEY='';$env:GOOGLE_API_KEY='';$env:ARGUS_INTEGRATION_RECEIPT_DIR=$r
$env:NODE_OPTIONS='--require="'+((Join-Path $root 'integration-net-fence.cjs').Replace('\','/'))+'"'
$sha=(git rev-parse HEAD);$env:ARGUS_INTEGRATION_SHA=$sha
@{sha=$sha;tests=$Tests;responsesMixedLoad=[bool]$ResponsesMixedLoad;start=(Get-Date).ToString('o');port=$Port}|ConvertTo-Json -Depth 5 |Set-Content -LiteralPath (Join-Path $r 'started.json')
$running=$false;$code=1
try {
 & "$pg\initdb.exe" -D $data -U postgres -A scram-sha-256 "--pwfile=$file" -E UTF8 --no-locale *> (Join-Path $r 'db-init.log');if($LASTEXITCODE -ne 0){throw 'init failed'}
 & "$pg\pg_ctl.exe" -D $data -l (Join-Path $r 'db.log') -o "-h 127.0.0.1 -p $Port" -w start; if($LASTEXITCODE -ne 0){throw 'pg start failed'};$running=$true
 & "$pg\createdb.exe" -h 127.0.0.1 -p $Port -U postgres mfbmt_test; if($LASTEXITCODE -ne 0){throw 'db creation failed'}
 & node ".\node_modules\vitest\vitest.mjs" run --maxWorkers=1 $Tests *> (Join-Path $r 'test.log')
 $code=$LASTEXITCODE
} catch {$_|Out-String|Set-Content -LiteralPath (Join-Path $r 'error.log')} finally {
 if($running){& "$pg\pg_ctl.exe" -D $data -m fast -w stop; $LASTEXITCODE |Set-Content -LiteralPath (Join-Path $r 'cleanup.exit')}
 if(Test-Path -LiteralPath $file){Remove-Item -LiteralPath $file}
 $code|Set-Content -LiteralPath (Join-Path $r 'test.exit')
}
exit $code
