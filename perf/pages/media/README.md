# Media

`clip.webm` is an 8 s 640x360 VP8 test pattern generated locally with:

```
ffmpeg -f lavfi -i "testsrc2=size=640x360:rate=24:duration=8" -c:v libvpx -b:v 200k -an clip.webm
```

It is force-added (`git add -f`) because the repo ignores `*.webm` exports.
