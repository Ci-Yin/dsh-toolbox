/** One module-qualified assemble task, never shell source, flags or install tasks. */
export function isAndroidGradleTask(value) {
  return typeof value === 'string' && value.length <= 200
    && /^:?(?:[A-Za-z_][A-Za-z0-9_-]*:)*assemble[A-Z][A-Za-z0-9_]*$/.test(value)
}

/** An explicit APK filename; filesystem containment is checked by the Host at run time. */
export function isAndroidApkPath(value) {
  return typeof value === 'string' && value.toLowerCase().endsWith('.apk')
    && !/[\u0000\r\n*?]/u.test(value)
}
