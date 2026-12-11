import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { FiTrash2 } from "react-icons/fi";

export default function RemoveItemConfirmModal({ itemName, collection, onCancel, onConfirm }) {
  const dialogRef = useRef(null);
  const cancelButtonRef = useRef(null);

  useEffect(() => {
    cancelButtonRef.current?.focus();
  }, []);

  const handleKeyDown = (event) => {
    if (event.key !== "Tab") return;

    const buttons = dialogRef.current?.querySelectorAll("button:not(:disabled)");
    if (!buttons?.length) return;

    const firstButton = buttons[0];
    const lastButton = buttons[buttons.length - 1];
    if (event.shiftKey && document.activeElement === firstButton) {
      event.preventDefault();
      lastButton.focus();
    } else if (!event.shiftKey && document.activeElement === lastButton) {
      event.preventDefault();
      firstButton.focus();
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-[#21140d]/60 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <section
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="remove-item-title"
        aria-describedby="remove-item-description"
        onKeyDown={handleKeyDown}
        className="w-full max-w-sm rounded-2xl border border-[#eee4d8] bg-[#fffdfa] p-6 shadow-2xl"
      >
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-red-50 text-red-600">
          <FiTrash2 size={21} aria-hidden="true" />
        </div>
        <h2 id="remove-item-title" className="mt-4 text-center text-lg font-extrabold text-[#351d0e]">
          Remove from your {collection}?
        </h2>
        <p id="remove-item-description" className="mt-2 text-center text-sm leading-6 text-[#725d4b]">
          Are you sure you want to remove <span className="font-semibold text-[#351d0e]">{itemName}</span> from your {collection}?
        </p>
        <div className="mt-6 flex justify-center gap-3">
          <button
            ref={cancelButtonRef}
            type="button"
            onClick={onCancel}
            className="rounded-xl border border-[#e5d8ca] px-5 py-2.5 text-sm font-bold text-[#594333] transition hover:bg-[#fcf5ed]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="rounded-xl bg-red-600 px-5 py-2.5 text-sm font-bold text-white transition hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600"
          >
            Remove item
          </button>
        </div>
      </section>
    </div>,
    document.body,
  );
}
