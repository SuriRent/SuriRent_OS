export default function CardBrands({ compact = false }) {
  return (
    <span className={`payment-card-brands flex max-w-full origin-left items-center gap-x-1 ${compact ? '' : 'flex-wrap gap-y-0.5 sm:gap-x-1.5 xl:[@media(max-height:740px)]:scale-75'}`} aria-label="Visa, Mastercard en UnionPay">
      <span className={`text-[10px] font-black italic text-[#1434CB] ${compact ? '' : 'sm:text-sm'}`}>VISA</span>
      <span className={`relative flex h-3 w-5 items-center ${compact ? '' : 'sm:h-5 sm:w-8'}`}>
        <span className={`absolute left-0 h-3 w-3 rounded-full bg-[#EB001B] ${compact ? '' : 'sm:h-5 sm:w-5'}`} />
        <span className={`absolute right-0 h-3 w-3 rounded-full bg-[#F79E1B]/95 mix-blend-multiply ${compact ? '' : 'sm:h-5 sm:w-5'}`} />
      </span>
      <img src="/payment-logos/unionpay.png" alt="" className={`h-3 w-auto ${compact ? '' : 'sm:h-5'}`} />
    </span>
  );
}
