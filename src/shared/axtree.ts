import { scrubSensitiveUrl } from './safety.js';

export interface RawAxValue {
  type?: string;
  value?: unknown;
}

export interface RawAxProperty {
  name: string;
  value?: RawAxValue;
}

export interface RawAxNode {
  nodeId: string;
  ignored?: boolean;
  role?: RawAxValue;
  name?: RawAxValue;
  value?: RawAxValue;
  properties?: RawAxProperty[];
  childIds?: string[];
  backendDOMNodeId?: number;
}

export interface DomRectBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CompactAxElement {
  ref: string;
  backendDOMNodeId?: number;
  role: string;
  name: string;
  value?: string;
  states: string[];
  rect?: DomRectBox;
  interactive: boolean;
}

export interface CompactAxSnapshot {
  url: string;
  title: string;
  viewport: { width: number; height: number; scrollX: number; scrollY: number };
  elements: CompactAxElement[];
  textTree: string;
  truncated: boolean;
}

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'treeitem'
]);

const LANDMARK_OR_TEXT_ROLES = new Set([
  'heading',
  'StaticText',
  'img',
  'dialog',
  'alertdialog',
  'alert',
  'banner',
  'navigation',
  'main',
  'region',
  'table',
  'row',
  'cell',
  'columnheader',
  'listitem'
]);

const INTERESTING_PROPS = new Set([
  'focused',
  'disabled',
  'checked',
  'selected',
  'expanded',
  'required',
  'readonly',
  'level',
  'pressed',
  'protected'
]);

function strVal(v?: RawAxValue): string {
  if (!v || v.value === undefined || v.value === null) return '';
  return String(v.value).replace(/\s+/g, ' ').trim();
}

function isProtectedNode(node: RawAxNode, role: string, passwordBackendIds?: Set<number>): boolean {
  if (node.backendDOMNodeId !== undefined && passwordBackendIds?.has(node.backendDOMNodeId)) {
    return true;
  }
  if (role.toLowerCase() === 'password') return true;
  for (const prop of node.properties ?? []) {
    if (prop.name === 'protected' && prop.value?.value === true) return true;
    if (prop.name === 'inputType' && String(prop.value?.value || '').toLowerCase() === 'password') {
      return true;
    }
  }
  return false;
}

/**
 * Reduces a raw CDP Accessibility.getFullAXTree response + DOM bounding boxes
 * into a compact, token-efficient element list & text tree with [e1]..[eN] refs.
 */
export function buildCompactAxSnapshot(params: {
  url: string;
  title: string;
  viewport: { width: number; height: number; scrollX: number; scrollY: number };
  nodes: RawAxNode[];
  rectsByBackendId?: Map<number, DomRectBox>;
  passwordBackendIds?: Set<number>;
  filterContainerRect?: DomRectBox;
  interactiveOnly?: boolean;
  maxNodes?: number;
}): CompactAxSnapshot {
  const {
    url,
    title,
    viewport,
    nodes,
    rectsByBackendId = new Map(),
    passwordBackendIds,
    filterContainerRect,
    interactiveOnly = false,
    maxNodes = 200
  } = params;

  const nodeMap = new Map<string, RawAxNode>();
  for (const n of nodes) {
    nodeMap.set(n.nodeId, n);
  }

  const elements: CompactAxElement[] = [];
  const lines: string[] = [];
  const visited = new Set<string>();
  let refCounter = 0;
  let truncated = false;

  const inFilterContainer = (rect?: DomRectBox): boolean => {
    if (!filterContainerRect) return true;
    if (!rect) return false;
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    return (
      cx >= filterContainerRect.x - 2 &&
      cx <= filterContainerRect.x + filterContainerRect.width + 2 &&
      cy >= filterContainerRect.y - 2 &&
      cy <= filterContainerRect.y + filterContainerRect.height + 2
    );
  };

  const walk = (nodeId: string, depth: number, parentInteractiveName: string): void => {
    if (elements.length >= maxNodes) {
      truncated = true;
      return;
    }
    if (visited.has(nodeId)) return;
    visited.add(nodeId);

    const node = nodeMap.get(nodeId);
    if (!node) return;

    const role = strVal(node.role) || 'unknown';
    const name = strVal(node.name);
    const rawValue = strVal(node.value);
    const isProtected = isProtectedNode(node, role, passwordBackendIds);
    const value = isProtected && rawValue ? '[REDACTED]' : rawValue;
    const isInteractive = INTERACTIVE_ROLES.has(role);
    const isStructural = LANDMARK_OR_TEXT_ROLES.has(role);
    const rect =
      node.backendDOMNodeId !== undefined
        ? rectsByBackendId.get(node.backendDOMNodeId)
        : undefined;

    const states: string[] = [];
    for (const prop of node.properties ?? []) {
      if (!INTERESTING_PROPS.has(prop.name)) continue;
      const pv = prop.value?.value;
      if (pv === true) {
        states.push(prop.name);
      } else if (typeof pv === 'string' && pv !== 'false') {
        states.push(`${prop.name}=${pv}`);
      } else if (typeof pv === 'number') {
        states.push(`${prop.name}=${pv}`);
      }
    }
    if (isProtected && !states.includes('protected')) {
      states.push('protected');
    }

    const isDuplicateStaticText =
      role === 'StaticText' &&
      parentInteractiveName.length > 0 &&
      name === parentInteractiveName;

    const hasReadableContent = name.length > 0 || value.length > 0;
    const include =
      !node.ignored &&
      !isDuplicateStaticText &&
      role !== 'RootWebArea' &&
      role !== 'none' &&
      role !== 'generic' &&
      inFilterContainer(rect) &&
      (isInteractive || (!interactiveOnly && isStructural && hasReadableContent));

    if (include) {
      refCounter += 1;
      const ref = `e${refCounter}`;
      const clippedName = name.length > 140 ? `${name.slice(0, 137)}...` : name;
      const clippedVal = value.length > 100 ? `${value.slice(0, 97)}...` : value;

      const el: CompactAxElement = {
        ref,
        backendDOMNodeId: node.backendDOMNodeId,
        role,
        name: clippedName,
        ...(clippedVal ? { value: clippedVal } : {}),
        states,
        ...(rect ? { rect } : {}),
        interactive: isInteractive
      };
      elements.push(el);

      const indent = '  '.repeat(Math.min(depth, 6));
      const stateSuffix = states.length > 0 ? ` {${states.join(', ')}}` : '';
      const valSuffix = clippedVal ? ` val=${JSON.stringify(clippedVal)}` : '';
      const namePart = clippedName ? ` ${JSON.stringify(clippedName)}` : '';
      const coordPart = rect
        ? ` @(${Math.round(rect.x + rect.width / 2)},${Math.round(rect.y + rect.height / 2)})`
        : '';
      lines.push(`${indent}[${ref}] ${role}${namePart}${valSuffix}${stateSuffix}${coordPart}`);
    }

    const nextDepth = include ? depth + 1 : depth;
    const nextParentName = isInteractive && name ? name : parentInteractiveName;
    for (const childId of node.childIds ?? []) {
      if (elements.length >= maxNodes) {
        truncated = true;
        break;
      }
      walk(childId, nextDepth, nextParentName);
    }
  };

  if (nodes.length > 0) {
    walk(nodes[0].nodeId, 0, '');
  }

  return {
    url: scrubSensitiveUrl(url),
    title,
    viewport,
    elements,
    textTree: lines.join('\n'),
    truncated
  };
}
