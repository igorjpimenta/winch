export interface FormField {
  name: string;
  label: string;
  value: string;
  placeholder?: string;
  hint?: string;
  required?: boolean;
  error?: string | null;
}

export function validateFormFields(fields: FormField[]) {
  const errors: Record<string, string> = {};
  for (const field of fields) {
    if (field.error) errors[field.name] = field.error;
    else if (field.required && !String(field.value ?? "").trim()) errors[field.name] = `${field.label} is required`;
  }
  return errors;
}

export function nextFieldIndex(current: number, count: number, direction = 1) {
  if (count <= 0) return 0;
  return (current + (direction >= 0 ? 1 : -1) + count) % count;
}
