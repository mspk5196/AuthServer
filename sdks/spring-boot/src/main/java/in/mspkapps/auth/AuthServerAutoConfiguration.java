package in.mspkapps.auth;

import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;

@AutoConfiguration
@EnableConfigurationProperties(AuthServerProperties.class)
public class AuthServerAutoConfiguration {

    @Bean
    @ConditionalOnMissingBean
    public AuthServerClient authServerClient(AuthServerProperties properties) {
        return new AuthServerClient(properties);
    }
}
