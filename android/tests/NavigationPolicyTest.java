package sr.surirent.tenant;

public class NavigationPolicyTest {
    public static void main(String[] args) {
        check(NavigationPolicy.isAppUrl("https://app.surirent.sr/kiosk/huurder"));
        check(NavigationPolicy.isAppUrl("https://app.surirent.sr/klantenscherm"));
        check(NavigationPolicy.isAppUrl("https://app.surirent.sr/klantenscherm?display=123#token=example"));
        check(NavigationPolicy.isAppUrl("https://app.surirent.sr:443/kiosk/huurder?pairing=123"));
        check(!NavigationPolicy.isAppUrl("https://app.surirent.sr.evil.example/kiosk/huurder"));
        check(!NavigationPolicy.isAppUrl("https://user:password@app.surirent.sr/kiosk/huurder"));
        check(!NavigationPolicy.isAppUrl("https://app.surirent.sr:8443/kiosk/huurder"));
        check(!NavigationPolicy.isAppUrl("http://app.surirent.sr/kiosk/huurder"));
        check(!NavigationPolicy.isAppUrl(null));
        check(NavigationPolicy.isPopupUrl("https://checkout.example.test/payment"));
        check(NavigationPolicy.isPopupUrl("blob:https://app.surirent.sr/receipt"));
        check(NavigationPolicy.isPopupUrl("about:blank"));
        for (String url : new String[]{"http://checkout.example.test", "file:///private", "javascript:alert(1)",
                "intent://payment", "blob:https://other.example/receipt", "https://password@checkout.example.test", "invalid["}) {
            check(!NavigationPolicy.isPopupUrl(url));
        }
        System.out.println("Navigation policy tests passed.");
    }

    private static void check(boolean result) {
        if (!result) throw new AssertionError("Navigation policy failed");
    }
}
