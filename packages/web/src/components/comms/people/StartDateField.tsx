import { AlertTriangleIcon } from "lucide-react";
import { useId, type ReactNode } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

import { formatStart, toDateInput, toVisibleFrom, type StartChoice, type StartValue } from "./peopleMeta";

const CHOICES: readonly { readonly value: StartChoice; readonly label: string }[] = [
  { value: "now", label: "From now" },
  { value: "week", label: "Last 7 days" },
  { value: "month", label: "Last 30 days" },
  { value: "date", label: "From a date" },
  { value: "all", label: "Everything" },
];

/** Stands in place of the date for email. */
export function WholeConversationNotice({ children }: { children?: ReactNode }) {
  return (
    <Alert variant="warning">
      <AlertTriangleIcon />
      <AlertTitle>Whole conversation</AlertTitle>
      <AlertDescription>
        {children} They see everything in the thread, also older mail that is quoted or forwarded in it.
      </AlertDescription>
    </Alert>
  );
}

export function StartDateField({
  value,
  current,
  onChange,
}: {
  value: StartValue;
  /** The start that is saved now, to offer it as it is. */
  current?: number;
  onChange: (value: StartValue) => void;
}) {
  const labelId = useId();
  const dateId = useId();
  const errorId = useId();
  const badDate = value.choice === "date" && value.date !== "" && toVisibleFrom(value) === null;
  const choices = current === undefined ? CHOICES : [
    { value: "keep" as const, label: `No change (${current === 0 ? "everything" : formatStart(current)})` }, ...CHOICES,
  ];
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap gap-3">
        <div className="flex min-w-40 flex-1 flex-col gap-2">
          <FieldLabel id={labelId}>Messages they see</FieldLabel>
          <Select
            items={choices}
            value={value.choice}
            onValueChange={(choice) => choice && onChange({ ...value, choice })}
          >
            <SelectTrigger aria-labelledby={labelId} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {choices.map((choice) => (
                <SelectItem key={choice.value} value={choice.value}>
                  {choice.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {value.choice === "date" && (
          <div className="min-w-40 flex-1">
            <Field data-invalid={badDate}>
              <FieldLabel htmlFor={dateId}>Start date</FieldLabel>
              <Input
                id={dateId}
                type="date"
                max={toDateInput(Date.now())}
                value={value.date}
                aria-invalid={badDate}
                aria-describedby={badDate ? errorId : undefined}
                onChange={(event) => onChange({ ...value, date: event.target.value })}
              />
              {badDate && <FieldError id={errorId}>Choose today or an earlier date.</FieldError>}
            </Field>
          </div>
        )}
      </div>
      {value.choice === "all" && (
        <Alert variant="warning">
          <AlertTriangleIcon />
          <AlertDescription>Old messages can hold passwords, codes and private details.</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
