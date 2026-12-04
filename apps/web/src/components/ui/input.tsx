import { cn } from "@/lib/utils";

const field = "w-full rounded-md border border-input bg-card px-3 text-sm placeholder:text-muted-foreground/70 disabled:opacity-60";
export const Input = ({ className, ...p }: React.ComponentProps<"input">) => <input className={cn(field, "h-10", className)} {...p} />;
export const Textarea = ({ className, ...p }: React.ComponentProps<"textarea">) => <textarea className={cn(field, "min-h-24 py-2", className)} {...p} />;
export const Select = ({ className, ...p }: React.ComponentProps<"select">) => <select className={cn(field, "h-10 cursor-pointer", className)} {...p} />;
export const Label = ({ className, ...p }: React.ComponentProps<"label">) => <label className={cn("mb-1 block text-sm font-medium", className)} {...p} />;
