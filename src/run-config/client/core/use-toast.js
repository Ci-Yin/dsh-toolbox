// Source port: @xiaoso/dsh-run-config 0.2.4, 13ea0048 (MIT).
export function createUseToast(runtime) {
  const { React } = runtime
  const { useRef, useState } = React
  const { Toast } = runtime.primitives
  /**
  * Shared transient-toast hook over the official `Toast` primitive (top-center
  * banner: slides in, holds 3s, fades out, then unmounts). The owner calls
  * `show(text, icon?)` from event handlers; re-showing restarts the cycle via
  * a per-show key. Rendered wherever the caller mounts it (Toast portals to
  * document.body itself).
  * @module @xiaoso/dsh-run-config/client/useToast
  */
  /** Manage one transient `Toast` per component. */
  function useToast() {
    const [toast, setToast] = useState(undefined)
    const seqRef = useRef(0)
    return {
      node: toast === undefined ? null : (React.createElement(Toast, {
        key: toast.seq, text: toast.text, icon: toast.icon, onDone: () => {
          setToast(undefined)
        }
      })),
      show: (text, icon) => {
        seqRef.current += 1
        setToast({ seq: seqRef.current, text, icon })
      },
    }
  }

  return useToast
}
