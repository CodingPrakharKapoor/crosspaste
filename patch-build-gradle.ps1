# patch-build-gradle.ps1
# Adds the androidx.work (WorkManager) dependency to app-android/app/build.gradle
# if it isn't already present. Required by HeartbeatWorker.kt.
#
# Run from the project root:
#   powershell -ExecutionPolicy Bypass -File patch-build-gradle.ps1

$gradle = "app-android\app\build.gradle"
if (-not (Test-Path $gradle)) {
    # Try .kts variant
    $gradle = "app-android\app\build.gradle.kts"
    if (-not (Test-Path $gradle)) {
        Write-Error "build.gradle not found in app-android\app\"
        exit 1
    }
}

$content = Get-Content $gradle -Raw

if ($content -match "androidx\.work") {
    Write-Host "WorkManager dependency already present in $gradle — nothing to do."
    exit 0
}

# Insert the dependency right before the closing brace of the dependencies block.
$workDep = if ($gradle -match "\.kts$") {
    '    implementation("androidx.work:work-runtime-ktx:2.9.1")'
} else {
    "    implementation 'androidx.work:work-runtime-ktx:2.9.1'"
}

if ($content -match "(dependencies\s*\{[\s\S]*?)(\})") {
    $content = $content -replace "(dependencies\s*\{[\s\S]*?)(\})", "`$1$workDep`r`n`$2"
    Set-Content -Path $gradle -Value $content -Encoding UTF8
    Write-Host "Added androidx.work:work-runtime-ktx:2.9.1 to $gradle"
} else {
    Write-Error "Could not find dependencies block in $gradle"
    Write-Host "Add this line manually inside dependencies { ... }:"
    Write-Host "    implementation 'androidx.work:work-runtime-ktx:2.9.1'"
    exit 1
}

Write-Host ""
Write-Host "Done. Rebuild the APK:"
Write-Host "  cd app-android && .\build-apk.ps1"
