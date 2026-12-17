/**
 * The mark: three bars that get shorter and fainter, first string to third, drawn in the
 * colour of the text around it. The same bars are in brand/mark.svg and, on a dark
 * square, in public/favicon.svg; test/ui-safety.test.ts keeps all three the same.
 */
export function Logo() {
  return (
    <svg className="logo" viewBox="0 0 18 18" aria-hidden="true" focusable="false">
      <rect x="1" y="2.5" width="16" height="3" rx="1.2" fill="currentColor" />
      <rect x="1" y="7.5" width="11" height="3" rx="1.2" fill="currentColor" fillOpacity=".6" />
      <rect x="1" y="12.5" width="6.5" height="3" rx="1.2" fill="currentColor" fillOpacity=".32" />
    </svg>
  );
}
