import { classes } from '../styles.js'

/** The existing run pill, with two fixed control positions for Android apps. */
export function createRunCombo(runtime) {
  const { React, Spinner } = runtime
  const { IconChevronDownOutlineMedium, Tooltip } = runtime.primitives
  const h = React.createElement
  const css = classes.RunCombo
  const glyph = kind => kind === 'spinner' ? h(Spinner) : h('svg', {
    width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': true,
  }, kind === 'stop' ? h('rect', { x: 3, y: 3, width: 8, height: 8, rx: 1, fill: 'currentColor' })
    : kind === 'rerun' || kind === 'refresh' ? h('path', { d: 'M11.5 6A4.6 4.6 0 1 0 11 10 M11.5 2.5V6H8', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' })
      : h('path', { d: 'M4 2.5 L11.5 7 L4 11.5 Z', fill: 'currentColor' }))
  return function RunCombo({ icon, name, placeholder, open, runEnabled, pickLabel, runLabel, runTooltipDisabled = false,
    runAriaLabel, onPick, onRun, triggerRef, appPhase, lifecycle = false, controlPending = false, stopEnabled = false,
    onStop, onRefresh, rerunLabel, stopLabel, retryStopLabel, refreshLabel, busyLabel, primaryTooltip, refreshRequired = false, orphaned = false, refreshEnabled = true,
  }) {
    const deploying = appPhase === 'deploying'
    const stopping = appPhase === 'stopping'
    const unknown = appPhase === 'unknown'
    const refreshing = unknown || refreshRequired
    const again = ['running', 'exited', 'stopped', 'failed'].includes(appPhase)
    const primaryKind = controlPending || !refreshing && (deploying || stopping) ? 'spinner' : refreshing ? 'refresh' : again ? 'rerun' : 'play'
    const primaryLabel = primaryKind === 'spinner' ? busyLabel ?? runAriaLabel : refreshing ? refreshLabel : again ? rerunLabel : runAriaLabel
    const primaryEnabled = refreshing ? refreshEnabled && !controlPending : runEnabled && !deploying && !stopping && !controlPending && !orphaned
    const hasStop = lifecycle && (deploying || stopping || unknown || appPhase === 'running')
    const control = (label, enabled, attributes, kind, tooltip = label) => h(Tooltip, {
      label: tooltip, side: 'bottom', maxWidth: 400, portal: true, disabled: runTooltipDisabled || attributes['aria-hidden'] === true,
    }, h('span', { className: 'dsh-toolbox-run-config-action-anchor', tabIndex: enabled || attributes['aria-hidden'] ? undefined : 0,
      'aria-label': enabled || attributes['aria-hidden'] ? undefined : label, 'aria-disabled': enabled ? undefined : true,
      'aria-hidden': attributes['aria-hidden'], style: attributes['aria-hidden'] ? { visibility: 'hidden' } : undefined },
      h('button', { type: 'button', className: css.run, ...attributes, 'aria-label': label, disabled: !enabled }, glyph(kind))))
    return h('div', { className: css.combo, 'data-app-phase': lifecycle ? appPhase ?? 'idle' : undefined },
      h(Tooltip, { label: pickLabel ?? placeholder, side: 'bottom', maxWidth: 240, portal: true },
        h('button', { ref: triggerRef, type: 'button', className: open ? css.pick + ' ' + css.pickOpen : css.pick, 'aria-expanded': open, onClick: onPick },
          icon !== undefined ? h('span', { className: css.icon }, icon) : null,
          h('span', { className: css.name, title: typeof name === 'string' ? name : undefined }, name ?? placeholder),
          h(IconChevronDownOutlineMedium, { className: open ? css.chevron + ' ' + css.chevronOpen : css.chevron }))),
      control(primaryLabel ?? runAriaLabel, primaryEnabled, {
        'data-action': primaryKind, onClick: refreshing ? onRefresh : onRun,
      }, primaryKind, primaryTooltip ?? (lifecycle ? primaryLabel : runLabel)),
      lifecycle ? control(unknown ? retryStopLabel : stopLabel, hasStop && !stopping && !controlPending && stopEnabled, {
        'aria-hidden': hasStop ? undefined : true, tabIndex: hasStop ? undefined : -1,
        style: hasStop ? undefined : { visibility: 'hidden' }, 'data-action': 'stop', onClick: onStop,
      }, 'stop') : null)
  }
}
