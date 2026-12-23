import {createRequire} from 'node:module'
import path from 'node:path'
const ts=createRequire(import.meta.url)('typescript')
const p=path.posix

export function parseModule(file,source) {
  const ast=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true)
  const eager=[],lazy=[],uses=new Map(),reads=[],bindings=new Map()
  const literals=new Set(),patterns=new Set()
  const line=n=>ast.getLineAndCharacterOfPosition(n.getStart(ast)).line+1
  function remember(n){
    if(ts.isVariableDeclaration(n)&&ts.isIdentifier(n.name)&&n.initializer&&n.parent.flags&ts.NodeFlags.Const)
      bindings.set(n.name.text,bindings.has(n.name.text)?null:n.initializer)
    ts.forEachChild(n,remember)
  }
  remember(ast)
  let site
  const words=v=>{for(const name of v.split(/\s+/))if(/^-?[_a-zA-Z][\w-]*$/.test(name))site.add(name)}
  function names(n,seen=new Set()){
    if(!n||seen.has(n))return
    seen.add(n)
    if(ts.isStringLiteralLike(n)) words(n.text,n)
    else if(ts.isParenthesizedExpression(n)||ts.isAsExpression(n)||ts.isSatisfiesExpression(n)) names(n.expression,seen)
    else if(ts.isIdentifier(n)) names(bindings.get(n.text),seen)
    else if(ts.isConditionalExpression(n)){names(n.whenTrue,seen);names(n.whenFalse,seen)}
    else if(ts.isBinaryExpression(n)){
      if(n.operatorToken.kind===ts.SyntaxKind.AmpersandAmpersandToken) names(n.right,seen)
      else if([ts.SyntaxKind.BarBarToken,ts.SyntaxKind.QuestionQuestionToken].includes(n.operatorToken.kind)){names(n.left,seen);names(n.right,seen)}
    } else if(ts.isTemplateExpression(n)){
      let tails=['']
      function append(choices) {
        const next=new Set()
        for(const tail of tails)for(const choice of choices) {
          const split=(tail+choice).split(/\s+/)
          next.add(split.pop()); for(const complete of split)words(complete,n)
        }
        tails=[...next]
      }
      const variants=v=>ts.isStringLiteralLike(v)?[v.text]:ts.isConditionalExpression(v)?
        [...variants(v.whenTrue),...variants(v.whenFalse)]:['\0']
      append([n.head.text])
      for(const {expression,literal} of n.templateSpans){append(variants(expression));append([literal.text])}
      for(const tail of tails)words(tail,n)
    } else if(ts.isArrayLiteralExpression(n)) n.elements.forEach(v=>names(v,seen))
    else if(ts.isCallExpression(n)){
      if(ts.isPropertyAccessExpression(n.expression)&&['filter','join'].includes(n.expression.name.text)) names(n.expression.expression,seen)
      else if(['clsx','cx','classnames','classNames','cn'].includes(n.expression.getText(ast))) n.arguments.forEach(v=>names(v,seen))
    } else if(ts.isObjectLiteralExpression(n)) {
      for(const prop of n.properties)if(ts.isPropertyAssignment(prop)&&(ts.isIdentifier(prop.name)||ts.isStringLiteral(prop.name)))words(prop.name.text,prop.name)
    }
  }
  function readPath(n,seen=new Set()) {
    if(!n||seen.has(n))return
    seen.add(n)
    if(ts.isIdentifier(n))return readPath(bindings.get(n.text),seen)
    if(ts.isStringLiteralLike(n))return p.normalize(n.text)
    if(ts.isNewExpression(n)&&n.expression.getText(ast)==='URL'&&n.arguments?.[1]?.getText(ast)==='import.meta.url'){
      const s=readPath(n.arguments[0],seen);if(s)return p.join(p.dirname(file),s)
    }
    if(ts.isCallExpression(n)&&/^(?:(?:path|p)\.)?(?:join|resolve)$/.test(n.expression.getText(ast))){
      const parts=n.arguments.map(a=>{const k=a.getText(ast);return k==='process.cwd()'?'.':k==='__dirname'||k==='import.meta.dirname'?p.dirname(file):readPath(a,new Set(seen))})
      if(parts.every(a=>a!==undefined))return p.join(...parts)
    }
  }
  // Indirect class props, lookup tables and helpers may be defined in another live module.
  // Retain class-shaped data values rather than treating an untraced value as a deletion proof.
  const note=(v,dynamic=false)=>{
    for(const name of v.split(/\s+/)){
      if(/^-?[_a-zA-Z][\w-]*$/.test(name))literals.add(name)
      else if(dynamic&&name.includes('*')&&/^[\w*-]+$/.test(name)&&/[a-zA-Z]/.test(name))patterns.add(name.replace(/\*+/g,'*'))
    }
  }
  const shape=(n,seen=new Set())=>{
    if(!n||seen.has(n))return '*'
    seen=new Set(seen).add(n)
    if(ts.isStringLiteralLike(n))return n.text
    if(ts.isIdentifier(n))return shape(bindings.get(n.text),seen)
    if(ts.isConditionalExpression(n)){
      const yes=shape(n.whenTrue,seen),no=shape(n.whenFalse,seen)
      if(yes===no)return yes
      if([yes,no].every(s=>!s||/^\s/.test(s)))return ' '
    }
    if(ts.isParenthesizedExpression(n)||ts.isAsExpression(n))return shape(n.expression,seen)
    if(ts.isTemplateExpression(n))return n.head.text+n.templateSpans.map(s=>shape(s.expression,seen)+s.literal.text).join('')
    if(ts.isBinaryExpression(n)&&n.operatorToken.kind===ts.SyntaxKind.PlusToken)return shape(n.left,seen)+shape(n.right,seen)
    return '*'
  }
  const marked=new Set()
  function producer(n){
    if(!n||marked.has(n))return
    marked.add(n)
    if(ts.isShorthandPropertyAssignment(n))note(n.name.text)
    if(ts.isIdentifier(n)){producer(bindings.get(n.text));return}
    if(ts.isTemplateExpression(n)||ts.isBinaryExpression(n)&&n.operatorToken.kind===ts.SyntaxKind.PlusToken)note(shape(n),true)
    if(ts.isCallExpression(n)&&ts.isPropertyAccessExpression(n.expression)&&n.expression.name.text==='join'&&ts.isArrayLiteralExpression(n.expression.expression)&&n.arguments[0]&&ts.isStringLiteralLike(n.arguments[0]))
      note(n.expression.expression.elements.map(e=>shape(e)).join(n.arguments[0].text),true)
    ts.forEachChild(n,producer)
  }
  function walk(n){
    const parent=n.parent
    if(ts.isStringLiteralLike(n)){
      // Prop unions may feed a className verbatim. DOM IDs, labels and titles cannot.
      const attr=ts.isJsxAttribute(parent)?parent:ts.isJsxExpression(parent)&&ts.isJsxAttribute(parent.parent)?parent.parent:null
      if(!attr||attr.name.getText(ast)==='className'||!/^[a-z]/.test(attr.parent.parent.tagName.getText(ast)))note(n.text)
      for(const m of n.text.matchAll(/\bclass\s*=\s*["']([^"']*)["']/g))note(m[1])
    }
    if(ts.isJsxAttribute(n)&&/class(?:name)?$/i.test(n.name.getText(ast)))producer(n.initializer)
    if(ts.isPropertyAssignment(n)){
      if(ts.isIdentifier(n.name))literals.add(n.name.text)
      if(/class(?:name)?$/i.test(n.name.text??''))producer(n.initializer)
    }
    if(ts.isBinaryExpression(n)&&ts.isPropertyAccessExpression(n.left)&&n.left.name.text==='className')producer(n.right)
    if(ts.isCallExpression(n)&&ts.isPropertyAccessExpression(n.expression)){
      const target=n.expression
      if(ts.isPropertyAccessExpression(target.expression)&&target.expression.name.text==='classList'&&['add','toggle','replace'].includes(target.name.text))
        n.arguments.forEach(producer)
      if(target.name.text==='setAttribute'&&n.arguments[0]&&ts.isStringLiteralLike(n.arguments[0])&&n.arguments[0].text==='class')producer(n.arguments[1])
    }
    if(ts.isCallExpression(n)&&ts.isIdentifier(n.expression)&&['cls','clsx','cx','cn','classNames','classnames'].includes(n.expression.text))n.arguments.forEach(producer)
    // Another live module can use a helper return, data-map entry or custom prop as its className.
    const possibleData=parent&&(ts.isReturnStatement(parent)||ts.isArrowFunction(parent)||
      ts.isPropertyAssignment(parent)||ts.isArrayLiteralExpression(parent)||ts.isVariableDeclaration(parent)&&parent.parent.parent?.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)||
      ts.isJsxExpression(parent)&&ts.isJsxAttribute(parent.parent)&&!/^[a-z]/.test(parent.parent.parent.parent.tagName.getText(ast)))
    if((ts.isTemplateExpression(n)||ts.isBinaryExpression(n)&&n.operatorToken.kind===ts.SyntaxKind.PlusToken)&&
       possibleData&&/(?:^[\w]+-[\w-]*\*|\*-[\w-]+$)/.test(shape(n)))producer(n)
    if(ts.isImportDeclaration(n)||ts.isExportDeclaration(n)){
      const clause=ts.isImportDeclaration(n)?n.importClause:n.exportClause
      const named=clause?.namedBindings??clause
      const typeOnly=n.isTypeOnly||clause?.isTypeOnly||(!clause?.name&&named?.elements?.length&&named.elements.every(x=>x.isTypeOnly))
      if(!typeOnly&&n.moduleSpecifier&&ts.isStringLiteral(n.moduleSpecifier))eager.push(n.moduleSpecifier.text)
    } else if(ts.isCallExpression(n)){
      if(n.expression.kind===ts.SyntaxKind.ImportKeyword&&ts.isStringLiteralLike(n.arguments[0]))lazy.push(n.arguments[0].text)
      if(/^(?:fs\.)?readFileSync$/.test(n.expression.getText(ast))){
        const target=readPath(n.arguments[0]);if(target?.endsWith('.css'))reads.push({target,line:line(n)})
      }
    } else if(ts.isJsxAttribute(n)&&n.name.getText(ast)==='className'&&n.initializer){
      site=new Set()
      names(ts.isJsxExpression(n.initializer)?n.initializer.expression:n.initializer)
      for(const name of site){if(!uses.has(name))uses.set(name,[]);uses.get(name).push(line(n))}
    }
    ts.forEachChild(n,walk)
  }
  walk(ast)
  return {eager,lazy,uses,reads,literals,patterns,imports:[...eager,...lazy]}
}
