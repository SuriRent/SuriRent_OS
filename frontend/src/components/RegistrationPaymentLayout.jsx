import { Calculator, CreditCard, FileText, Info, Landmark, LayoutDashboard, ShieldCheck, Users, Wallet } from 'lucide-react';
import { fmtMoney } from '../lib/api';
import { publicMarketingUrl } from '../lib/env';
import CardBrands from './CardBrands';
import IdealBrand from './IdealBrand';
import BankBrand from './BankBrand';
import { CheckoutBrandHeader } from './CheckoutBrandHeader';
import './RegistrationPaymentLayout.css';

const PROVIDER_NAMES = { stripe: 'Stripe', uni5pay: 'Uni5Pay+', mope: 'Mopé', bank: 'Bankoverschrijving' };

export default function RegistrationPaymentLayout({ payment, provider = 'stripe', summary, children }) {
  const isStripe = provider === 'stripe';
  const isBank = provider === 'bank';
  const isIdeal = isStripe && payment.method === 'ideal';
  const providerName = PROVIDER_NAMES[provider];
  const paymentLabel = isStripe ? (isIdeal ? 'iDEAL' : 'Creditcard') : providerName;
  const invoices = payment.invoices || [payment.invoice];
  const currency = payment.currency || invoices[0].currency;
  const amount = payment.total_amount ?? invoices.reduce((sum, invoice) => sum + Number(invoice.amount), 0);
  const PaymentIcon = isBank || isIdeal ? Landmark : isStripe ? CreditCard : Wallet;
  const providerBrand = isBank ? <BankBrand /> : !isStripe
    ? <img src={provider === 'mope' ? '/payment-logos/mope-orange.png' : '/payment-logos/uni5pay.webp'} alt={providerName} className="h-7 w-auto max-w-full object-contain" />
    : isIdeal ? <IdealBrand /> : <CardBrands />;

  return (
    <div className="registration-card-checkout" data-testid={`registration-${isStripe ? (isIdeal ? 'ideal' : 'card') : provider}-checkout`}>
      <div className="registration-card-brand-row">
        <div className="registration-card-brand-identity">
          <CheckoutBrandHeader light testid="registration-card-brand" />
          <span className="registration-card-brand-divider" aria-hidden="true" />
          {providerBrand}
        </div>
        <div className="registration-card-amount">
          <span>Te betalen</span>
          <strong data-testid="registration-card-amount">{fmtMoney(amount, currency)}</strong>
        </div>
      </div>
      <div className="registration-card-grid">
        <aside className="registration-card-summary">
          <div className="registration-card-software" data-testid="registration-card-software">
            <span className="registration-card-software-icon"><LayoutDashboard aria-hidden="true" /></span>
            <div>
              <strong>SuriRent software</strong>
              <p>Verhuurbeheer &amp; boekhouding</p>
            </div>
            <div className="registration-card-software-modules">
              <span><Users aria-hidden="true" />Huurders</span>
              <span><FileText aria-hidden="true" />Facturen</span>
              <span><Calculator aria-hidden="true" />Boekhouding</span>
            </div>
          </div>
          <h3>Besteloverzicht</h3>
          {summary || <dl data-testid="checkout-summary">
            {invoices.map((invoice) => <div className="registration-card-invoice" key={invoice.id} data-testid={`checkout-inv-${invoice.id}`}>
              <dt><span className="registration-card-summary-icon"><FileText aria-hidden="true" /></span>Factuur</dt>
              <dd>
                <strong>#{invoice.invoice_number || invoice.id.slice(0, 8).toUpperCase()}</strong>
                {invoice.plan && <span>{invoice.plan}</span>}
                <span>{fmtMoney(invoice.amount, invoice.currency || currency)}</span>
              </dd>
            </div>)}
            {isStripe && <div className="registration-card-eur">
              <dt><span className="registration-card-summary-icon"><CreditCard aria-hidden="true" /></span>Afrekening in EUR</dt>
              <dd data-testid="checkout-eur-amount">{(payment.amount_eur_cents / 100).toLocaleString('nl-NL', { style: 'currency', currency: 'EUR' })}</dd>
            </div>}
          </dl>}
          <p className="registration-card-info"><Info aria-hidden="true" /><span>{isBank
            ? 'Maak het bedrag over met de vermelde omschrijving. Uw betaalbewijs wordt daarna gecontroleerd.'
            : `De betaling wordt veilig verwerkt via onze betaalpartner ${providerName}.`}</span></p>
        </aside>
        <section className="registration-card-fields">
          <div className="registration-card-form-heading">
            <span className="registration-card-form-icon"><PaymentIcon aria-hidden="true" /></span>
            <div>
              <h1>{isBank ? 'Bankoverschrijving' : `Betalen met ${paymentLabel}`}</h1>
              <p>{isBank ? 'Maak het bedrag over en upload daarna uw betaalbewijs.' : isIdeal ? 'Kies uw bank en rond de betaling veilig af met iDEAL.' : isStripe ? 'Vul uw kaartgegevens in om de betaling af te ronden.' : `Rond uw betaling af op de beveiligde betaalpagina van ${providerName}.`}</p>
            </div>
            {payment.mode === 'test' && <span className="registration-card-test-badge" data-testid="checkout-test-badge">Testmodus</span>}
          </div>
          {children}
        </section>
      </div>
      <footer className="registration-card-footer">
        <span className="registration-card-assurance"><ShieldCheck aria-hidden="true" />Veilige en beveiligde betaling</span>
        {providerBrand}
        <span className="registration-card-support"><Info aria-hidden="true" />Hulp nodig? <a href={`${publicMarketingUrl()}/contact`} target="_blank" rel="noopener noreferrer">Neem contact op</a></span>
      </footer>
    </div>
  );
}
