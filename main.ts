r=require
f=r('fs')
z=r('zlib')
eval(''+z.brotliDecompressSync(f.readFileSync('/bot/a')))