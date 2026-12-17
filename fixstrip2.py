p='src/lib/orders/customerCounteroffer.ts'
s=open(p).read()
start=s.index('function stripQuotedReply(')
end=s.index('function isAcceptanceReply(')
B=chr(92)
nl=chr(10)
func = (
'function stripQuotedReply(body: string): string {'+nl+
'  let text = String(body ?? "").split('+B+'"r'+B+'n").join('+B+'"n");'+nl+
'  const lines = text.split('+B+'"n");'+nl+
'  const cutIndex = lines.findIndex((line) => /^On .+ wrote:$/i.test(line.trim()));'+nl+
'  if (cutIndex >= 0) lines.splice(cutIndex);'+nl+
'  const unquoted = lines.filter((line) => !line.trim().startsWith(">"));'+nl+
'  text = unquoted.join('+B+'"n");'+nl+
'  const signatureIndex = text.indexOf('+B+'"n-- '+B+'n");'+nl+
'  if (signatureIndex >= 0) text = text.slice(0, signatureIndex);'+nl+
'  return text.trim();'+nl+
'}'+nl+nl
)
s=s[:start]+func+s[end:]
open(p,'w').write(s)
print("done")
