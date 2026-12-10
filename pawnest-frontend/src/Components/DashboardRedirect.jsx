import { Navigate } from "react-router";
import useRole from "./useRole";

const DashboardRedirect = () => {
  const { role, loading } = useRole();

  if (loading) return <div className="p-20 text-center font-display text-2xl text-espresso">Loading dashboard...</div>;

  return <Navigate to={role === 'admin' ? "/dashboard/users" : "/dashboard/addpet"} replace />;
};

export default DashboardRedirect;