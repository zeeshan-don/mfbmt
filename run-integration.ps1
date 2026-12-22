param([Parameter(Mandatory=$true)][string]$Label,[string[]]$Tests,[int]$Port=55941,[switch]$ResponsesMixedLoad,[ValidateSet("FrontHalf","CompanyLoad","GraphLoad","GmailLoad")][string]$Dedicated="")
$ErrorActionPreference='Stop'
$root=$PSScriptRoot
Set-Location -LiteralPath $root
if($Label -notmatch '^[a-z0-9-]{2,40}$'){throw 'invalid label'}
$dbname='mfbmt_test'
if($Dedicated){
 if($Tests -or $ResponsesMixedLoad){throw 'Named acceptance database requires its exact single suite'}
 switch($Dedicated){
 'FrontHalf'{$dbname='argus_front_half_e2e';$Tests=@('tests/argus-front-half-acceptance.test.ts');$env:ARGUS_FRONT_HALF_ACCEPTANCE='1';$env:ARGUS_FRONT_HALF_DRAFT_ALL='1';$env:ARGUS_FRONT_HALF_NEGOTIATE='1';$env:TAVILY_API_KEY='argus-fixture-only'}
 'CompanyLoad'{$dbname='argus_load_100_e2e';$Tests=@('tests/argus-company-rounds-load.test.ts');$env:ARGUS_LOAD_ACCEPTANCE='1'}
 'GraphLoad'{$dbname='argus_mail_load_e2e';$Tests=@('tests/argus-mail-load.test.ts');$env:ARGUS_MAIL_LOAD_ACCEPTANCE='1';$env:EMAIL_MAX_MESSAGES_PER_RUN='50'}
 'GmailLoad'{$dbname='argus_gmail_load_e2e';$Tests=@('tests/argus-gmail-mail-load.test.ts');$env:ARGUS_GMAIL_LOAD_ACCEPTANCE='1';$env:EMAIL_MAX_MESSAGES_PER_RUN='50'}
 }
}
$r=Join-Path $root ('.overnight-'+$Label)
if(Test-Path -LiteralPath $r){throw 'receipt path exists'}
[void](New-Item -ItemType Directory -Path $r)
$pg='C:\Program Files\PostgreSQL\16\bin'
$data=Join-Path $r 'cluster';$pw=[guid]::NewGuid().ToString('N');$file=Join-Path $r 'local-fixture.pass'
[IO.File]::WriteAllText($file,$pw)
if([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains $Port){throw "dedicated test port busy"}
$env:Path="$pg;$env:Path";$env:npm_config_offline='true';$env:CHECKPOINT_DISABLE='1'
if($ResponsesMixedLoad){$env:ARGUS_RESPONSES_MIXED_LOAD='1'}
$env:DATABASE_URL="postgresql://postgres:${pw}@127.0.0.1:${Port}/${dbname}?schema=public";$env:TEST_DATABASE_URL=$env:DATABASE_URL
$env:PGPASSWORD=$pw;$env:NODE_ENV='test';$env:CI='1';$env:ARGUS_TRANSPORT='recording';$env:AI_PROVIDER='none';$env:WEB_SEARCH_PROVIDER='none';$env:OPENAI_API_KEY='';$env:GOOGLE_API_KEY='';$env:ARGUS_INTEGRATION_RECEIPT_DIR=$r
$env:NODE_OPTIONS='--require="'+((Join-Path $root 'integration-net-fence.cjs').Replace('\','/'))+'"'
$sha=(git rev-parse HEAD);$env:ARGUS_INTEGRATION_SHA=$sha
@{sha=$sha;tests=$Tests;responsesMixedLoad=[bool]$ResponsesMixedLoad;dedicated=$Dedicated;databaseName=$dbname;start=(Get-Date).ToString('o');port=$Port}|ConvertTo-Json -Depth 5 |Set-Content -LiteralPath (Join-Path $r 'started.json')
$running=$false;$code=1
try {
 & "$pg\initdb.exe" -D $data -U postgres -A scram-sha-256 "--pwfile=$file" -E UTF8 --no-locale *> (Join-Path $r 'db-init.log');if($LASTEXITCODE -ne 0){throw 'init failed'}
 & "$pg\pg_ctl.exe" -D $data -l (Join-Path $r 'db.log') -o "-h 127.0.0.1 -p $Port" -w start; if($LASTEXITCODE -ne 0){throw 'pg start failed'};$running=$true
 & "$pg\createdb.exe" -h 127.0.0.1 -p $Port -U postgres $dbname; if($LASTEXITCODE -ne 0){throw 'db creation failed'}
 if($Dedicated){
 # These original suites require their exact database name. Use a newly initialized
 # loopback-only cluster, apply the repository schema, keep all suite guards on,
 # and select only the matched file. Do not substitute a shared or live database.
 $env:SKIP_TEST_DB='1';$env:STORAGE_ROOT=Join-Path $r 'storage';$env:ARGUS_RESPONSES_ENABLED='0';$env:ARGUS_RESPONSES_API_KEY=''
 & node ".\node_modules\prisma\build\index.js" migrate deploy --schema=prisma/schema.prisma *> (Join-Path $r 'dedicated-migrate.log');if($LASTEXITCODE -ne 0){throw 'Disposable schema migration failed'}
 }
 & node ".\node_modules\vitest\vitest.mjs" run --maxWorkers=1 $Tests *> (Join-Path $r 'test.log')
 $code=$LASTEXITCODE
} catch {$_|Out-String|Set-Content -LiteralPath (Join-Path $r 'error.log')} finally {
 if($running){& "$pg\pg_ctl.exe" -D $data -m fast -w stop; $LASTEXITCODE |Set-Content -LiteralPath (Join-Path $r 'cleanup.exit')}
 if(Test-Path -LiteralPath $file){Remove-Item -LiteralPath $file}
 $code|Set-Content -LiteralPath (Join-Path $r 'test.exit')
}
exit $code
