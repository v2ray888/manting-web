#!/bin/bash
# 每次改完 js/css 跑一次：给静态资源换版本号，避免手机/浏览器吃旧缓存
V="?v=$(date +%Y%m%d%H%M%S)"
python3 - "$V" <<'PY'
import sys, re
v = sys.argv[1]
p = 'index.html'
s = open(p).read()
s = re.sub(r'(href="[^"]+?\.(?:css|webmanifest|svg))(\?v=[^"]*")', r'\1' + v + '"', s)
s = re.sub(r'(src="[^"]+?\.js)(\?v=[^"]*")', r'\1' + v + '"', s)
open(p, 'w').write(s)

q = 'js/audio.js'
a = open(q).read()
stamp = v.split('=')[1]
a = re.sub(r'(dsp-processor\.js\?v=)[0-9a-z]+', r'\g<1>' + stamp, a)
a = re.sub(r'(dsp-core\.js\?v=)[0-9a-z]+', r'\g<1>' + stamp, a)
open(q, 'w').write(a)
print('bumped to', v)
PY
