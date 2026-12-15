#!/bin/bash
C='[{"gate":4,"codec":"avc1.640033","bitrate":1500000,"fps":10,"keyEveryMs":10000,"mode":"constant"},{"gate":4,"codec":"avc1.640033","bitrate":2000000,"fps":10,"keyEveryMs":10000,"mode":"constant"},{"gate":4,"codec":"avc1.640033","bitrate":1000000,"fps":5,"keyEveryMs":10000,"mode":"constant","maxW":2560},{"gate":4,"codec":"avc1.640033","bitrate":1500000,"fps":10,"keyEveryMs":10000,"mode":"variable"}]'
for run in ":23|Entire screen|h-4k-busy" ":21|Entire screen|h-4k-typ" ":24|Entire screen|h-1080-busy" ":22|Entire screen|h-1080-typ"; do
  IFS='|' read d s t <<< "$run"
  echo "== $t"; node s3.mjs "$d" "$s" 20 "$C" "$t" 2>&1 | grep -v '^track'
done
