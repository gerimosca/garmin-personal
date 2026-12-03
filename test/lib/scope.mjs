// Minimal scope analysis for browser scripts: which identifiers in a node
// are not declared inside it ("free"), and which free names are assigned.
// Handles var/let/const/function/class, params, catch, for-scopes, labels.

const isFn = (n) => n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression";

function patternNames(p, out = []) {
  if (!p) return out;
  if (p.type === "Identifier") out.push(p.name);
  else if (p.type === "ObjectPattern") p.properties.forEach((x) => patternNames(x.type === "RestElement" ? x.argument : x.value, out));
  else if (p.type === "ArrayPattern") p.elements.forEach((x) => patternNames(x, out));
  else if (p.type === "AssignmentPattern") patternNames(p.left, out);
  else if (p.type === "RestElement") patternNames(p.argument, out);
  return out;
}

// var declarations anywhere in a function body (not entering nested functions).
function hoistedVars(node, out) {
  const visit = (n) => {
    if (!n || typeof n.type !== "string") return;
    if (isFn(n) || n.type === "ClassBody") return;
    if (n.type === "VariableDeclaration" && n.kind === "var") n.declarations.forEach((d) => patternNames(d.id, out));
    for (const k of Object.keys(n)) {
      if (k === "loc") continue;
      const v = n[k];
      if (Array.isArray(v)) v.forEach(visit);
      else if (v && typeof v.type === "string") visit(v);
    }
  };
  visit(node);
  return out;
}

function blockDecls(stmts) {
  const out = [];
  for (const s of stmts) {
    if (s.type === "VariableDeclaration" && s.kind !== "var") s.declarations.forEach((d) => patternNames(d.id, out));
    if ((s.type === "FunctionDeclaration" || s.type === "ClassDeclaration") && s.id) out.push(s.id.name);
  }
  return out;
}

/**
 * Free identifiers of `root` (a node or an array of statements treated as one
 * block). Returns { reads: Map<name, firstLine>, writes: Set<name> } for
 * names not declared within root.
 */
export function freeNames(root) {
  const reads = new Map(), writes = new Set();
  const stack = [];
  const declared = (name) => stack.some((s) => s.has(name));
  const ref = (name, line) => { if (!declared(name) && !reads.has(name)) reads.set(name, line); };
  const push = (names) => stack.push(new Set(names));
  const pop = () => stack.pop();

  function visitFn(n) {
    push(n.type === "FunctionExpression" && n.id ? [n.id.name] : []);
    const params = n.params.flatMap((p) => patternNames(p));
    const inner = n.body.type === "BlockStatement" ? [...hoistedVars(n.body, []), ...blockDecls(n.body.body)] : [];
    push([...params, "arguments", ...inner]);
    n.params.forEach((p) => visitPatternDefaults(p));
    if (n.body.type === "BlockStatement") n.body.body.forEach((s) => visit(s, n.body, "body"));
    else visit(n.body, n, "body");
    pop(); pop();
  }
  function visitPatternDefaults(p) {
    if (!p) return;
    if (p.type === "AssignmentPattern") { visit(p.right, p, "right"); visitPatternDefaults(p.left); }
    else if (p.type === "ObjectPattern") p.properties.forEach((x) => { if (x.computed) visit(x.key, x, "key"); visitPatternDefaults(x.type === "RestElement" ? x.argument : x.value); });
    else if (p.type === "ArrayPattern") p.elements.forEach(visitPatternDefaults);
    else if (p.type === "RestElement") visitPatternDefaults(p.argument);
  }
  function assignTarget(t) {
    if (t.type === "Identifier") { if (!declared(t.name)) { writes.add(t.name); ref(t.name, t.loc.start.line); } }
    else if (t.type === "MemberExpression") visit(t, null, null);
    else if (t.type === "ObjectPattern" || t.type === "ArrayPattern") patternNames(t).forEach((nm) => { if (!declared(nm)) { writes.add(nm); reads.has(nm) || reads.set(nm, t.loc.start.line); } });
  }

  function visit(n, parent, key) {
    if (!n || typeof n.type !== "string") return;
    switch (n.type) {
      case "Identifier":
        if (parent && parent.type === "MemberExpression" && key === "property" && !parent.computed) return;
        if (parent && /^(Property|PropertyDefinition|MethodDefinition)$/.test(parent.type) && key === "key" && !parent.computed) return;
        ref(n.name, n.loc.start.line);
        return;
      case "FunctionDeclaration": case "FunctionExpression": case "ArrowFunctionExpression":
        return visitFn(n);
      case "ClassDeclaration": case "ClassExpression":
        push(n.id ? [n.id.name] : []);
        if (n.superClass) visit(n.superClass, n, "superClass");
        visit(n.body, n, "body");
        pop();
        return;
      case "BlockStatement": case "StaticBlock":
        push(blockDecls(n.body));
        n.body.forEach((s) => visit(s, n, "body"));
        pop();
        return;
      case "ForStatement": case "ForInStatement": case "ForOfStatement": {
        const init = n.init || n.left;
        push(init && init.type === "VariableDeclaration" && init.kind !== "var" ? init.declarations.flatMap((d) => patternNames(d.id)) : []);
        for (const k of ["init", "test", "update", "left", "right", "body"]) if (n[k]) {
          if (k === "left" && n[k].type !== "VariableDeclaration") assignTarget(n[k]);
          else visit(n[k], n, k);
        }
        pop();
        return;
      }
      case "CatchClause":
        push(n.param ? patternNames(n.param) : []);
        visit(n.body, n, "body");
        pop();
        return;
      case "VariableDeclarator":
        visitPatternDefaults(n.id);
        if (n.init) visit(n.init, n, "init");
        return;
      case "AssignmentExpression":
        assignTarget(n.left);
        visit(n.right, n, "right");
        return;
      case "UpdateExpression":
        assignTarget(n.argument);
        return;
      case "LabeledStatement":
        visit(n.body, n, "body");
        return;
      case "BreakStatement": case "ContinueStatement":
        return;
      case "Property":
        if (n.computed) visit(n.key, n, "key");
        visit(n.value, n, "value");
        return;
      case "MethodDefinition": case "PropertyDefinition":
        if (n.computed) visit(n.key, n, "key");
        if (n.value) visit(n.value, n, "value");
        return;
    }
    for (const k of Object.keys(n)) {
      if (k === "loc" || k === "start" || k === "end") continue;
      const v = n[k];
      if (Array.isArray(v)) v.forEach((c) => visit(c, n, k));
      else if (v && typeof v.type === "string") visit(v, n, k);
    }
  }

  if (Array.isArray(root)) {
    push([...root.flatMap((s) => hoistedVars(s, [])), ...blockDecls(root)]);
    root.forEach((s) => visit(s, null, null));
    pop();
  } else visit(root, null, null);
  return { reads, writes };
}

export { patternNames, blockDecls, hoistedVars };
