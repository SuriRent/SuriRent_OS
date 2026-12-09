package sr.surirent.tenant;

import java.net.URI;
import java.net.URISyntaxException;

public final class NavigationPolicy {
    private NavigationPolicy() {}

    public static boolean isAppUrl(String value) {
        URI uri = parse(value);
        return uri != null && isHttps(uri) && "app.surirent.sr".equalsIgnoreCase(uri.getHost())
                && (uri.getPort() == -1 || uri.getPort() == 443);
    }

    public static boolean isPopupUrl(String value) {
        if ("about:blank".equals(value)) return true;
        if (value != null && value.startsWith("blob:")) return isAppUrl(value.substring(5));
        URI uri = parse(value);
        return uri != null && isHttps(uri);
    }

    private static boolean isHttps(URI uri) {
        return "https".equalsIgnoreCase(uri.getScheme()) && uri.getHost() != null
                && uri.getRawUserInfo() == null;
    }

    private static URI parse(String value) {
        if (value == null) return null;
        try {
            return new URI(value);
        } catch (URISyntaxException error) {
            return null;
        }
    }
}
