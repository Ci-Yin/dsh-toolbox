export function createConfigIcon(React, primitives, type, size = 14) {
  if (type !== 'android') return React.createElement(type === 'llm' ? primitives.IconThinkOutlineRegular : primitives.IconCodeOutlineRegular, { size })
  return React.createElement('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true, style: { color: '#70bf83' } },
    React.createElement('path', { d: 'M5 13a7 7 0 0 1 14 0v5H5zM8 6 6 3m10 3 2-3M3 13v6m18-6v6M8 18v3m8-3v3', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
    React.createElement('circle', { cx: 9, cy: 10, r: 1, fill: 'currentColor' }), React.createElement('circle', { cx: 15, cy: 10, r: 1, fill: 'currentColor' }))
}
