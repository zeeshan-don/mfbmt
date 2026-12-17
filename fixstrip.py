p='src/lib/orders/customerCounteroffer.ts'
s=open(p).read()
start=s.index('function stripQuotedReply(')
end=s.index('function isAcceptanceReply(')
new = '''function stripQuotedReply(body: string): string {
  let text = String(body ?? "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const cutIndex = lines.findIndex((line) => /^On .+ wrote:$/i.test(line.trim()));
  if (cutIndex >= 0) lines.splice(cutIndex);
  const unquoted = lines.filter((line) => !line.trim().startsWith(">"));
  text = unquoted.join("\n");
  const signatureIndex = text.indexOf("\n-- \n");
  if (signatureIndex >= 0) text = text.slice(0, signatureIndex);
  return text.trim();
}

'''
s=s[:start]+new+s[end:]
open(p,'w').write(s)
print("done")
