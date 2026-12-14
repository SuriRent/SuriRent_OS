const SIZES = {
  default: { button: 'h-7 w-12', track: 'h-7 w-12', thumb: 'h-6 w-6', on: 'left-[1.4rem]', off: 'left-0.5', top: 'top-0.5' },
  compact: { button: 'h-6 w-11', track: 'h-6 w-11', thumb: 'h-5 w-5', on: 'left-[22px]', off: 'left-0.5', top: 'top-0.5' },
  inset: { button: 'h-7 w-12', track: 'h-7 w-12', thumb: 'h-5 w-5', on: 'left-6', off: 'left-1', top: 'top-1' },
};

export default function SwitchControl({ checked, onChange, label, testid, disabled = false, size = 'default', activeColor = 'bg-[#FF5C00]' }) {
  const styles = SIZES[size];
  return (
    <button type="button" role="switch" aria-checked={!!checked} aria-label={label}
      onClick={onChange} disabled={disabled} data-testid={testid}
      className={`flex ${styles.button} shrink-0 items-center justify-center rounded-full bg-transparent disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-orange-500`}>
      <span aria-hidden="true" className={`relative block shrink-0 ${styles.track} rounded-full transition-colors ${checked ? activeColor : 'bg-slate-300'}`}>
        <span className={`absolute ${styles.top} ${styles.thumb} rounded-full bg-white shadow transition-all ${checked ? styles.on : styles.off}`} />
      </span>
    </button>
  );
}
