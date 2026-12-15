#!/bin/bash
C='[{"codec":"avc1.640033","bitrate":1500000,"fps":10,"keyEveryMs":5000},{"gate":4,"codec":"avc1.640033","bitrate":1500000,"fps":10,"keyEveryMs":5000},{"gate":8,"codec":"avc1.640033","bitrate":1500000,"fps":10,"keyEveryMs":5000},{"gate":4,"codec":"avc1.640033","bitrate":1500000,"fps":10,"keyEveryMs":10000}]'
for run in ":21|Static notes|g-idle" ":21|Typing|g-typing" ":21|Entire screen|g-4k-typ" ":23|Entire screen|g-4k-busy" ":22|Entire screen|g-1080-typ"; do
  IFS='|' read d s t <<< "$run"
  echo "== $t"; node s3.mjs "$d" "$s" 20 "$C" "$t" 2>&1 | grep -v '^track'
done
