#!/usr/bin/env bash
# Builds crtwarp.jar (dex) for app_process. Needs a JDK (17+) and an Android SDK with platform 34 and
# build-tools: JDK=/path/to/jdk SDK=/path/to/android-sdk ./build.sh (defaults: $JAVA_HOME, $ANDROID_HOME).
# Unity's Android support ships both (.../PlaybackEngines/AndroidPlayer/OpenJDK and .../SDK).
set -euo pipefail
cd "$(dirname "$0")"
JDK="${JDK:-${JAVA_HOME:?set JDK or JAVA_HOME}}"
SDK="${SDK:-${ANDROID_HOME:?set SDK or ANDROID_HOME}}"
# Git Bash on Windows needs Windows paths for java; elsewhere use them as they are.
winpath() { if command -v cygpath >/dev/null; then cygpath -w "$1"; else echo "$1"; fi; }
JAR="$SDK/platforms/android-34/android.jar"
D8JAR="$(ls -d "$SDK"/build-tools/*/ | sort -V | tail -1)lib/d8.jar"
rm -rf out && mkdir -p out/classes
"$JDK/bin/javac" -source 8 -target 8 -Xlint:-options -encoding UTF-8 -cp "$JAR" -d out/classes $(find src -name '*.java')
( cd out/classes && "$JDK/bin/jar" cf ../classes.jar . )
"$JDK/bin/java" -cp "$(winpath "$D8JAR")" com.android.tools.r8.D8 --min-api 29 --lib "$(winpath "$JAR")" --output "$(winpath "$PWD/out")" "$(winpath "$PWD/out/classes.jar")"
( cd out && rm -f crtwarp.jar && "$JDK/bin/jar" cf crtwarp.jar classes.dex )
ls -la out/crtwarp.jar
