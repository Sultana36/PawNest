import { Navigate } from "react-router";
import useRole from "./useRole";

// Hides admin pages from normal users. The real protection is in the backend.
const AdminRoute = ({ children }) => {
  const { role, loading } = useRole();

  if (loading) {
    return <div className="p-20 text-center font-display text-2xl text-espresso">Checking access...</div>;
  }
  return role === "admin" ? children : <Navigate to="/dashboard" replace />;
};

export default AdminRoute;