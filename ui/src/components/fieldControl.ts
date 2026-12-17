export interface FieldControlProps {
  id: string;
  'aria-describedby'?: string;
  'aria-invalid'?: true;
}

/**
 * The props that tie a control to its field: the id its label points at, the hint and
 * error read out after its name, and `aria-invalid` while there is an error.
 */
export function fieldControl(id: string, hasHint: boolean, hasError: boolean): FieldControlProps {
  const described = [hasHint && `${id}-hint`, hasError && `${id}-error`].filter(Boolean).join(' ');
  return {
    id,
    ...(described && { 'aria-describedby': described }),
    ...(hasError && { 'aria-invalid': true as const }),
  };
}
