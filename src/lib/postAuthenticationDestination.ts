/** Post-authentication routing only, never an access grant or onboarding mutation. */
export type AuthenticatedRoutingUser={isActive:boolean;role:string;mustChangePassword:boolean;organization:{status:string;onboardingCompletedAt:Date|null}};
export function postAuthenticationDestination(user:AuthenticatedRoutingUser|null,fallback="/"){
 if(!user?.isActive||user.organization.status!=="ACTIVE")return "/login";
 if(user.mustChangePassword)return "/account?first=1";
 return user.role==="OWNER"&&user.organization.onboardingCompletedAt===null?"/onboarding":fallback;
}
export const authenticatedRoutingSelect={isActive:true,role:true,mustChangePassword:true,organization:{select:{status:true,onboardingCompletedAt:true}}} as const;
