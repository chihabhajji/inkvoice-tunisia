import { FileText, Loader2, Paperclip, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ApiError, api, type EmailDraft } from "@/api/client";
import { FormDialog } from "@/components/shared/FormDialog";
import { FormField } from "@/components/shared/FormField";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useDirty } from "@/hooks/use-unsaved-changes";
import { useTranslation } from "@/i18n";
import { MAX_CC, parseAddressList } from "@/lib/email-list";
import { formatApiError } from "@/lib/format-api-error";
import { isQuoteKind, type QuoteKind } from "@/lib/quote-kind";
import { formatFileSize } from "@/lib/receipt-file";
import { getCurrentLocale } from "@/lib/utils";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  invoiceId: string;
  customerEmail: string | null;
  /** The other addresses it goes to, separated by commas. */
  customerCc?: string;
  invoiceNumber: string;
  onSuccess: () => void;
  type?: "invoice" | "credit_note" | QuoteKind;
}

// The dialog's words for each kind of document.
const WORDS = {
  invoice: { title: "send_dialog.send_invoice", sent: "send_dialog.invoice_sent" },
  credit_note: { title: "send_dialog.send_credit_note", sent: "send_dialog.credit_note_sent" },
  quote: { title: "send_dialog.send_quote", sent: "send_dialog.quote_sent" },
  proforma: { title: "send_dialog.send_proforma", sent: "send_dialog.proforma_sent" },
};

/** A file the email will carry, with a button that takes it off. */
function AttachmentChip({
  name,
  title,
  onRemove,
}: {
  name: string;
  title: string;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  return (
    <span
      className="inline-flex max-w-full items-center gap-1.5 rounded-md border bg-muted/40 py-1 pr-1 pl-2 text-xs"
      title={title}
    >
      <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="truncate font-medium">{name}</span>
      <Button
        variant="ghost"
        size="icon-xs"
        onClick={onRemove}
        aria-label={t("send_dialog.remove_attachment", { name })}
        title={t("send_dialog.remove_attachment", { name })}
      >
        <X />
      </Button>
    </span>
  );
}

export function SendInvoiceDialog({
  open,
  onOpenChange,
  invoiceId,
  customerEmail,
  customerCc = "",
  invoiceNumber,
  onSuccess,
  type = "invoice",
}: Props) {
  const { t } = useTranslation();
  const [to, setTo] = useState(customerEmail || "");
  const [cc, setCc] = useState(customerCc);
  const [bcc, setBcc] = useState("");
  const [subject, setSubject] = useState("");
  const [message, setMessage] = useState("");
  const [from, setFrom] = useState("");
  const [replyTo, setReplyTo] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  // The document as a PDF, offered when the server has a renderer (the draft
  // names the file).
  const [attachPdf, setAttachPdf] = useState(false);
  // The invoice's files for the customer, ticked until the user unticks them.
  const [files, setFiles] = useState<NonNullable<EmailDraft["files"]>>([]);
  const [leftOut, setLeftOut] = useState<string[]>([]);
  // The email as it would go out unchanged; null until it loads, or if it can't.
  const [draft, setDraft] = useState<EmailDraft | null>(null);
  const isQuote = isQuoteKind(type);
  const [draftLoading, setDraftLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [toError, setToError] = useState("");
  const [ccError, setCcError] = useState("");
  const [bccError, setBccError] = useState("");
  const { dirty, markSaved } = useDirty({ to, cc, bcc, subject, message, from, replyTo });
  // A field with an error may be scrolled out of the dialog: focus brings it back.
  const toRef = useRef<HTMLInputElement>(null);
  const ccRef = useRef<HTMLInputElement>(null);
  const bccRef = useRef<HTMLInputElement>(null);

  // Each opening starts from the customer's addresses and the email as it
  // would go out, so closing the dialog drops what was typed.
  useEffect(() => {
    if (!open) return;
    const initial = {
      to: customerEmail || "",
      cc: customerCc,
      bcc: "",
      subject: "",
      message: "",
      from: "",
      replyTo: "",
    };
    setTo(initial.to);
    setCc(initial.cc);
    setBcc(initial.bcc);
    setSubject(initial.subject);
    setMessage(initial.message);
    setFrom(initial.from);
    setReplyTo(initial.replyTo);
    setToError("");
    setCcError("");
    setBccError("");
    setAttachPdf(false);
    setFiles([]);
    setLeftOut([]);
    setDraft(null);
    markSaved(initial);

    let cancelled = false;
    setDraftLoading(true);
    const load = isQuote ? api.getQuoteEmailDraft : api.getInvoiceEmailDraft;
    load(invoiceId)
      .then((r) => {
        if (cancelled) return;
        setDraft(r.data);
        setAttachPdf(!!r.data.pdf_file);
        setFiles(r.data.files ?? []);
        setSubject(r.data.subject);
        setMessage(r.data.body);
        markSaved({ ...initial, subject: r.data.subject, message: r.data.body });
      })
      .catch(() => {
        // Empty fields send the email from the template, as before.
      })
      .finally(() => {
        if (!cancelled) setDraftLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, customerEmail, customerCc, invoiceId, type, markSaved]);

  const pdfFile = draft?.pdf_file ?? null;
  const chosenFiles = files.filter((file) => !leftOut.includes(file.id));
  const nothingAttached = !(pdfFile && attachPdf) && chosenFiles.length === 0;
  const globalBcc = draft?.global_bcc?.join(", ");
  const number = draft?.number || invoiceNumber;

  const handleSubmit = async () => {
    if (!to.trim()) {
      setToError(t("send_dialog.recipient_required"));
      toRef.current?.focus();
      return;
    }
    const copies = parseAddressList(cc);
    if (!copies || copies.length > MAX_CC) {
      setCcError(
        copies ? t("send_dialog.cc_too_many", { count: MAX_CC }) : t("send_dialog.cc_invalid"),
      );
      ccRef.current?.focus();
      return;
    }
    const hiddenCopies = parseAddressList(bcc);
    if (!hiddenCopies || hiddenCopies.length > MAX_CC) {
      setBccError(
        hiddenCopies
          ? t("send_dialog.bcc_too_many", { count: MAX_CC })
          : t("send_dialog.bcc_invalid"),
      );
      bccRef.current?.focus();
      return;
    }
    // Text left as loaded is not sent, so the server renders the template
    // itself (with its layout, and the number a draft really gets).
    const editedSubject = subject.trim() !== (draft?.subject ?? "").trim();
    const editedBody = message.trim() !== (draft?.body ?? "").trim();
    setLoading(true);
    try {
      const common = {
        to: to.trim(),
        cc: copies.length > 0 ? copies.join(", ") : undefined,
        bcc: hiddenCopies.length > 0 ? hiddenCopies.join(", ") : undefined,
        subject: editedSubject && subject.trim() ? subject.trim() : undefined,
        body: editedBody && message.trim() ? message : undefined,
        from: from || undefined,
        reply_to: replyTo || undefined,
        attach_pdf: attachPdf,
      };
      if (isQuote) {
        await api.sendQuote(invoiceId, common);
      } else {
        await api.sendInvoice(invoiceId, {
          ...common,
          preview_number: draft?.number,
          // Without the draft the user has seen no files: the server sends them all.
          attachment_ids: draft ? chosenFiles.map((file) => file.id) : undefined,
        });
      }
      toast.success(t(WORDS[type].sent));
      onOpenChange(false);
      onSuccess();
    } catch (err: unknown) {
      if (err instanceof ApiError && err.code === "ATTACHMENT_NOT_FOUND") {
        toast.error(t("send_dialog.files_changed"));
        const fresh = await api.getInvoiceEmailDraft(invoiceId).catch(() => null);
        if (fresh) setFiles(fresh.data.files ?? []);
        return;
      }
      toast.error(
        err instanceof ApiError && err.code === "PDF_RENDER_FAILED"
          ? t("send_dialog.pdf_failed")
          : formatApiError(err, t),
      );
    } finally {
      setLoading(false);
    }
  };

  const loadingPlaceholder = draftLoading ? t("common.loading") : t("send_dialog.from_template");

  return (
    <FormDialog open={open} onOpenChange={onOpenChange} dirty={dirty && !loading}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t(WORDS[type].title, { number })}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4 py-2">
          <FormField label={t("send_dialog.to")} error={toError || undefined} required>
            <Input
              ref={toRef}
              type="email"
              value={to}
              onChange={(e) => {
                setTo(e.target.value);
                if (e.target.value.trim()) setToError("");
              }}
              placeholder="customer@example.com"
            />
          </FormField>
          <FormField
            label={t("send_dialog.cc")}
            hint={t("send_dialog.cc_hint")}
            error={ccError || undefined}
          >
            <Input
              ref={ccRef}
              type="email"
              multiple
              value={cc}
              onChange={(e) => {
                setCc(e.target.value);
                setCcError("");
              }}
              placeholder="accounts@example.com"
            />
          </FormField>
          <FormField
            label={t("send_dialog.bcc")}
            hint={
              globalBcc
                ? `${t("send_dialog.bcc_hint")} ${t("send_dialog.bcc_global", { addresses: globalBcc })}`
                : t("send_dialog.bcc_hint")
            }
            error={bccError || undefined}
          >
            <Input
              ref={bccRef}
              type="email"
              multiple
              value={bcc}
              onChange={(e) => {
                setBcc(e.target.value);
                setBccError("");
              }}
              placeholder="archive@example.com"
            />
          </FormField>
          <FormField label={t("send_dialog.subject")}>
            <Input
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              disabled={draftLoading}
              placeholder={loadingPlaceholder}
            />
          </FormField>
          <FormField label={t("send_dialog.message")} hint={t("send_dialog.message_hint")}>
            <Textarea
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              disabled={draftLoading}
              rows={9}
              placeholder={loadingPlaceholder}
              // The invoice link is one long unbroken word. Without this the box
              // sizes to it and stretches the dialog past the screen.
              className="[overflow-wrap:anywhere]"
            />
          </FormField>
          <FormField label={t("send_dialog.attachments")} group>
            <div className="flex flex-wrap items-center gap-2">
              {pdfFile && attachPdf && (
                <AttachmentChip
                  name={pdfFile.name}
                  title={pdfFile.name}
                  onRemove={() => setAttachPdf(false)}
                />
              )}
              {nothingAttached && (
                <span className="text-xs text-muted-foreground">
                  {t("send_dialog.no_attachments")}
                </span>
              )}
              {pdfFile && !attachPdf && (
                <Button variant="outline" size="xs" onClick={() => setAttachPdf(true)}>
                  <Paperclip data-icon="inline-start" />
                  {t("send_dialog.attach_pdf")}
                </Button>
              )}
            </div>
            {files.length > 0 && (
              <ul className="space-y-2 pt-1">
                {files.map((file) => (
                  <li key={file.id} className="flex items-start gap-2 text-xs">
                    <Checkbox
                      id={`attach-file-${file.id}`}
                      checked={!leftOut.includes(file.id)}
                      onCheckedChange={(checked) =>
                        setLeftOut((ids) =>
                          checked ? ids.filter((id) => id !== file.id) : [...ids, file.id],
                        )
                      }
                    />
                    <label
                      htmlFor={`attach-file-${file.id}`}
                      className="min-w-0 [overflow-wrap:anywhere]"
                    >
                      <span className="font-medium">{file.name}</span>{" "}
                      <span className="whitespace-nowrap text-muted-foreground">
                        {formatFileSize(file.size, getCurrentLocale())}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </FormField>
          {!!draft?.missing_fields?.length && (
            <p
              className="rounded-md border border-warning/30 bg-warning-soft p-3 text-sm text-warning wrap-anywhere"
              data-testid="missing-fields"
            >
              {t("custom_fields.missing", { fields: draft.missing_fields.join(", ") })}
            </p>
          )}
          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className="text-sm text-muted-foreground hover:text-foreground transition-colors"
          >
            {showAdvanced ? "− " : "+ "}
            {t("send_dialog.advanced")}
          </button>
          {showAdvanced && (
            <div className="space-y-4 border-l-2 border-muted pl-4">
              <FormField label={t("send_dialog.from")} hint={t("send_dialog.from_hint")}>
                <Input
                  type="email"
                  value={from}
                  onChange={(e) => setFrom(e.target.value)}
                  placeholder="billing@example.com"
                />
              </FormField>
              <FormField label={t("send_dialog.reply_to")} hint={t("send_dialog.reply_to_hint")}>
                <Input
                  type="email"
                  value={replyTo}
                  onChange={(e) => setReplyTo(e.target.value)}
                  placeholder="support@example.com"
                />
              </FormField>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={loading}>
            {t("common.cancel")}
          </Button>
          <Button onClick={handleSubmit} disabled={loading || draftLoading}>
            {loading && <Loader2 className="h-4 w-4 animate-spin mr-1" />}
            {t("send_dialog.send")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </FormDialog>
  );
}
