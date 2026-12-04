import { cn } from "@/lib/utils";

export const Card = ({ className, ...p }: React.ComponentProps<"div">) => <div className={cn("rounded-lg border border-border bg-card", className)} {...p} />;
export const CardHeader = ({ className, ...p }: React.ComponentProps<"div">) => <div className={cn("border-b border-border px-5 py-3", className)} {...p} />;
export const CardTitle = ({ className, ...p }: React.ComponentProps<"h2">) => <h2 className={cn("text-sm font-semibold", className)} {...p} />;
export const CardContent = ({ className, ...p }: React.ComponentProps<"div">) => <div className={cn("p-5", className)} {...p} />;
