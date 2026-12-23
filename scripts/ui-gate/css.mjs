// Split CSS syntax only at its own nesting level; quoted data URLs may contain entire rules.
const lex = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|[()[\]{},;:]|[^(){}[\],;:'"\\/]+|./gs
const tokens = s => [...s.matchAll(lex)].map(m => ({s:m[0].startsWith('/*') ? m[0].replace(/[^\n]/g,' ') : m[0], at:m.index}))
const tidy = s => s.trim().replace(/\s+/g, ' ')
export const selectorKey = s => tidy(s).replace(/\s*([>+~,])\s*/g,'$1')
export function parseCss(source) {
  const rules = [], imports = [], lines = [0]
  for (const m of source.matchAll(/\n/g)) lines.push(m.index + 1)
  const line = offset => {
    let lo=0, hi=lines.length
    while (hi-lo>1) { const mid=(lo+hi)>>1; if(lines[mid]<=offset) lo=mid; else hi=mid }
    return lo+1
  }
  let buf='', at=0, depth=0, ctx=[], selectors=[], decls=null, rule=null
  const stack=[]
  function flush() {
    const val = buf.trim()
    if (decls && val) {
      const i=val.indexOf(':')
      if(i>0) {
        const property=val.slice(0,i).trim().toLowerCase(), raw=val.slice(i+1).trim()
        const important=/!\s*important\s*$/i.test(raw)
        decls.push({property,value:important?raw.replace(/!\s*important\s*$/i,'').trim():raw,important,line:line(at+buf.search(/\S/))})
      }
    } else if (/^@import\b/i.test(val)) {
      const path=val.match(/^@import\s*(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^)\s;]+))/i)
      if(path) imports.push(path[1]??path[2]??path[3])
    }
    buf=''
  }
  for(const {s,at:pos} of tokens(source)) {
    if(!buf.length) at=pos
    if(s==='('||s==='[') depth++
    if(s===')'||s===']') depth--
    if(depth===0 && s==='{') {
      const head=buf.trim(), loc=line(at+buf.search(/\S/))
      stack.push([ctx,selectors,decls,rule]); rule=null
      if(head.startsWith('@')) {
        ctx=[...ctx,tidy(head).replace(/\s*([():,><=])\s*/g,'$1')]; selectors=[]; decls=null
        if(/^@(?:font-face|page|property|counter-style)\b/i.test(head)){decls=[];rules.push({selectors,ctx,line:loc,decls})}
      } else {
        selectors=splitSelectors(head).map(selectorKey)
        decls=[]; rule={selectors,ctx,line:loc,decls,start:at+buf.search(/\S/)}; rules.push(rule)
      }
      buf=''
    } else if(depth===0 && (s===';'||s==='}')) {
      flush()
      if(s==='}'&&stack.length) {
        if(rule){rule.end=pos+1;rule.endLine=line(pos)}
        ;[ctx,selectors,decls,rule]=stack.pop()
      }
    } else buf+=s
  }
  return {rules,imports}
}
function splitSelectors(head) {
  let depth=0, buf=''
  const result=[]
  for(const {s} of tokens(head)){
    if(s==='('||s==='[') depth++
    if(s===')'||s===']') depth--
    if(!depth&&s===','){result.push(buf);buf=''} else buf+=s
  }
  return [...result,buf]
}
export function classesIn(selector) {
  const bare=selector.replace(/\[(?:\\.|"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\]])*\]|"(?:\\.|[^"])*"|'(?:\\.|[^'])*'/g,'')
  return [...bare.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map(m=>m[1])
}
