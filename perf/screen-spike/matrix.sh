#!/bin/bash
C='[{"codec":"avc1.640033","bitrate":800000,"fps":10,"keyEveryMs":5000},{"codec":"avc1.640033","bitrate":1500000,"fps":10,"keyEveryMs":5000},{"codec":"avc1.640033","bitrate":2500000,"fps":10,"keyEveryMs":5000},{"codec":"avc1.640033","bitrate":1500000,"fps":10,"keyEveryMs":10000},{"codec":"avc1.640033","bitrate":1500000,"fps":5,"keyEveryMs":5000},{"codec":"avc1.640033","bitrate":1000000,"fps":10,"keyEveryMs":5000,"maxW":2560},{"codec":"vp8","bitrate":1500000,"fps":10,"keyEveryMs":5000}]'
for run in ":21|Entire screen|4k-typ" ":23|Entire screen|4k-busy" ":22|Entire screen|1080-typ" ":21|Static notes|4k-win-idle" ":22|PowerShell-like terminal|1080-win-term"; do
  IFS='|' read d s t <<< "$run"
  echo "== $t"; node s3.mjs "$d" "$s" 15 "$C" "$t" 2>&1 | grep -v '^track'
done
