# Windows one-shot harness. It will not run without independently verified **free**
# project/key and quota, and never uses the normal application key or .env file.
param([Parameter(Mandatory=$true)][string]$VerifiedProject,
      [Parameter(Mandatory=$true)][string]$VerifiedKeySuffix,
      [Parameter(Mandatory=$true)][switch]$VerifiedFreeModelQuota,
      [switch]$ReplyOnly,
      [int]$Port=57251)
$ErrorActionPreference='Stop'
if(!$VerifiedFreeModelQuota -or $VerifiedProject -ne 'Gemini Project' -or $VerifiedKeySuffix -cnotmatch '^[A-Za-z0-9_-]{4}$' -or $Port -lt 50000 -or $Port -gt 65000){throw 'Independently match Free (not Payment required), the exact masked key and positive model quota in AI Studio before this run'}
$root=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if((Get-Location).Path -ne $root -or !(Test-Path -LiteralPath (Join-Path $root 'tests/fixtures/gemini-only-network.cjs'))){throw 'Run from the Argus checkout'}
$path=Join-Path $root '.env.gemini-test.local'
if(!(Test-Path -LiteralPath $path -PathType Leaf)){throw 'Missing ignored test-only key file (do not change .env)'}
$kfile=Get-Item -LiteralPath $path;if(($kfile.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $kfile.Length -gt 1024){throw 'Unexpected test credential file'}
git check-ignore -q -- '.env.gemini-test.local';if($LASTEXITCODE -ne 0){throw 'Test key file must be Git ignored'}
$text=[IO.File]::ReadAllText($path).Trim()
if($text -cnotmatch '^\s*ARGUS_TEST_GEMINI_KEY\s*=\s*["'']?((?:AIza[A-Za-z0-9_-]{32,48}|AQ\.[A-Za-z0-9_.-]{30,400}))["'']?\s*$'){throw 'Test file must contain exactly one test-only key assignment'}
$key=$Matches[1];$text=$null
if(!$key.EndsWith($VerifiedKeySuffix,[StringComparison]::Ordinal)){throw 'The key does not match the separately verified Free project'}
$sha=(git rev-parse HEAD).Trim();git diff --quiet HEAD -- 'src' 'tests' 'scripts/verify-free-gemini.ps1';if($LASTEXITCODE -ne 0){throw 'Freeze the tested source before live validation'}
$work=Join-Path $root ('tmp-verify/gemini-free-once-'+$sha.Substring(0,12));if(Test-Path -LiteralPath $work){throw 'This revision has a prior run; do not repeat automatically'}
if($ReplyOnly){
 $old=Join-Path $root 'tmp-verify/gemini-free-once-ebd06f7969b5/gemini-turn-evidence.json'
 if(!(Test-Path -LiteralPath $old -PathType Leaf) -or (Get-FileHash -LiteralPath $old).Hash -ne 'BEF9DCD043CCC58A9C6C8B169E87A17658E0B1D0821E898B9634080D3A5BC409'){throw 'Prior synthetic RFQ receipt changed or missing; refuse reconstruction'}
}
$pg=Join-Path $env:ProgramFiles 'PostgreSQL/16/bin';if(!(Test-Path -LiteralPath (Join-Path $pg 'pg_ctl.exe'))){throw 'Local PostgreSQL 16 is required'}
if([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains $Port){throw 'Loopback fixture port is busy'}
[void](New-Item -ItemType Directory -Path $work)
$cluster=Join-Path $work 'cluster';$pwfile=Join-Path $work 'fixture-local.pass';$pw=[guid]::NewGuid().ToString('N');[IO.File]::WriteAllText($pwfile,$pw)
$running=$false;$exit=1
try{
 $env:PGPASSWORD=$pw;$env:NODE_ENV='test';$env:DATABASE_URL="postgresql://postgres:${pw}@127.0.0.1:${Port}/mfbmt_test?schema=public";$env:TEST_DATABASE_URL=$env:DATABASE_URL
 $env:ARGUS_TRANSPORT='recording';$env:AI_PROVIDER='none';$env:AI_API_KEY='';$env:AI_GOVERNOR_OPENAI_API_KEY='';$env:OPENAI_API_KEY='';$env:ARGUS_RESPONSES_API_KEY='';$env:TAVILY_API_KEY='';$env:EMAIL_INTAKE_PROVIDER='none';$env:WEB_SEARCH_PROVIDER='none'
 $env:npm_config_offline='true';$env:CHECKPOINT_DISABLE='1';$env:CI='1';$env:ARGUS_INTEGRATION_RECEIPT_DIR=$work
 $env:NODE_OPTIONS='--require="'+((Join-Path $root 'tests/fixtures/gemini-private-env.cjs').Replace('\','/'))+'" --require="'+((Join-Path $root 'tests/fixtures/gemini-only-network.cjs').Replace('\','/'))+'"'
 & (Join-Path $pg 'initdb.exe') -D $cluster -U postgres -A scram-sha-256 "--pwfile=$pwfile" -E UTF8 --no-locale *> (Join-Path $work 'init.log');if($LASTEXITCODE -ne 0){throw 'Disposable cluster initialization failed'}
 & (Join-Path $pg 'pg_ctl.exe') -D $cluster -l (Join-Path $work 'postgres.log') -o "-h 127.0.0.1 -p $Port" -w start;if($LASTEXITCODE -ne 0){throw 'Disposable cluster did not start'};$running=$true
 & (Join-Path $pg 'createdb.exe') -h 127.0.0.1 -p $Port -U postgres mfbmt_test;if($LASTEXITCODE -ne 0){throw 'Disposable database did not initialize'}
 $env:ARGUS_TEST_GEMINI_LIVE='SYNTHETIC_FREE_PROJECT_VERIFIED';$env:ARGUS_TEST_GEMINI_MODEL_QUOTA='VERIFIED_FREE';$env:ARGUS_TEST_GEMINI_KEY=$key;$key=$null
 $case=if($ReplyOnly){'body-rfq-gemini-reply-only-live$'}else{'body-rfq-ordinary-buyer-po-gemini-live$'}
 & node './node_modules/vitest/vitest.mjs' run --maxWorkers=1 'tests/procurement-responses-native.test.ts' '-t' $case *> (Join-Path $work 'test.log')
 $exit=$LASTEXITCODE
}finally{
 $env:ARGUS_TEST_GEMINI_KEY=$null;$key=$null
 if($running){& (Join-Path $pg 'pg_ctl.exe') -D $cluster -m fast -w stop;$LASTEXITCODE|Set-Content -LiteralPath (Join-Path $work 'cleanup.exit')}
 if(Test-Path -LiteralPath $pwfile){Remove-Item -LiteralPath $pwfile}
 $exit|Set-Content -LiteralPath (Join-Path $work 'test.exit')
}
exit $exit
